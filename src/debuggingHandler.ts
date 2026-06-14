// Copyright (c) Microsoft Corporation.

import * as vscode from 'vscode';
import { IDebugConfigurationManager } from './utils/debugConfigurationManager';
import { DebugState } from './debugState';
import { IDebuggingExecutor } from './debuggingExecutor';
import { logger } from './utils/logger';
import { resolveProcessByName } from './utils/processResolver';

const CONTINUE_DEFAULT_OBSERVATION_WINDOW_MS = 15000; // 15 seconds default
const STEP_DEFAULT_OBSERVATION_TIMEOUT_MS = 15000; // 15 seconds default
const CONTINUE_POLL_INTERVAL_MS = 200;

type ContinueCompletionReason = 'paused' | 'running' | 'terminated' | 'unknown';

interface ContinueResultPayload {
    status: ContinueCompletionReason;
    message: string;
    state: ReturnType<DebugState['toJSON']>;
}

/**
 * Interface for debugging handler operations.
 * All methods accept an optional AbortSignal to support cancellation when
 * the MCP transport closes (e.g. client timeout). This prevents disconnected
 * operations from blocking the shared OperationQueue.
 */
export interface IDebuggingHandler {
    handleStartDebugging(args: { fileFullPath: string; workingDirectory: string; testName?: string; configurationName?: string; processName?: string; processId?: number }, signal?: AbortSignal): Promise<string>;
    handleStopDebugging(signal?: AbortSignal): Promise<string>;
    handleStepOver(signal?: AbortSignal): Promise<string>;
    handleStepInto(signal?: AbortSignal): Promise<string>;
    handleStepOut(signal?: AbortSignal): Promise<string>;
    handleContinue(signal?: AbortSignal): Promise<string>;
    handleRestart(signal?: AbortSignal): Promise<string>;
    handleAddBreakpoint(args: { fileFullPath: string; lineContent: string }, signal?: AbortSignal): Promise<string>;
    handleRemoveBreakpoint(args: { fileFullPath: string; line: number }, signal?: AbortSignal): Promise<string>;
    handleClearAllBreakpoints(signal?: AbortSignal): Promise<string>;
    handleListBreakpoints(signal?: AbortSignal): Promise<string>;
    handleGetVariables(args: { scope?: 'local' | 'global' | 'all' }, signal?: AbortSignal): Promise<string>;
    handleEvaluateExpression(args: { expression: string }, signal?: AbortSignal): Promise<string>;
    handleGetDebugState(signal?: AbortSignal): Promise<string>;
}

/**
 * A simple async operation queue that ensures operations execute one at a time.
 * This prevents concurrent DAP requests from interfering with each other,
 * which is a common cause of "no response" issues when multiple requests
 * arrive nearly simultaneously.
 *
 * Supports AbortSignal: when a signal is aborted (e.g. client disconnected),
 * the operation is removed from the queue if still waiting, or its result is
 * discarded if already running. This prevents disconnected "zombie" operations
 * from blocking subsequent requests.
 */
class OperationQueue {
    private queue: Array<{
        operation: () => Promise<any>;
        resolve: (value: any) => void;
        reject: (reason: any) => void;
        name: string;
        signal?: AbortSignal;
    }> = [];
    private running = false;

    /**
     * Enqueue an operation. Returns a promise that resolves when the operation completes.
     * If an AbortSignal is provided and aborted while the operation is still queued,
     * the operation is removed from the queue and the promise is rejected immediately.
     */
    async enqueue<T>(name: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        // Reject immediately if already aborted
        if (signal?.aborted) {
            logger.info(`[Queue] Operation ${name} already aborted before enqueue, skipping`);
            return Promise.reject(new Error(`Operation ${name} was cancelled`));
        }

        return new Promise<T>((resolve, reject) => {
            const entry = { operation, resolve, reject, name, signal };
            this.queue.push(entry);
            logger.info(`[Queue] Enqueued operation: ${name} (queue depth: ${this.queue.length})`);

            // If signal aborts while this entry is still waiting in the queue, remove it
            if (signal) {
                const onAbort = () => {
                    const idx = this.queue.indexOf(entry);
                    if (idx !== -1) {
                        this.queue.splice(idx, 1);
                        logger.info(`[Queue] Removed aborted operation from queue: ${name} (queue depth: ${this.queue.length})`);
                        reject(new Error(`Operation ${name} was cancelled while queued`));
                    }
                    // If idx === -1, the operation is already running or finished;
                    // the running operation checks the signal itself.
                };
                signal.addEventListener('abort', onAbort, { once: true });
            }

            this.processNext();
        });
    }

    private async processNext(): Promise<void> {
        if (this.running || this.queue.length === 0) {
            return;
        }
        this.running = true;
        const { operation, resolve, reject, name, signal } = this.queue.shift()!;

        // Skip if already aborted while waiting
        if (signal?.aborted) {
            this.running = false;
            logger.info(`[Queue] Skipping already-aborted operation: ${name}`);
            reject(new Error(`Operation ${name} was cancelled while queued`));
            this.processNext();
            return;
        }

        logger.info(`[Queue] Starting operation: ${name} (remaining: ${this.queue.length})`);
        try {
            const result = await operation();
            resolve(result);
        } catch (error) {
            reject(error);
        } finally {
            this.running = false;
            logger.info(`[Queue] Completed operation: ${name}`);
            // Process next item in queue
            this.processNext();
        }
    }
}

/**
 * Handles debugging operations using the executor and configuration manager.
 * 
 * All debug operations are serialized through an OperationQueue to prevent
 * concurrent DAP requests from conflicting. Operations that read debugger state
 * (get_variables, evaluate_expression) include automatic retry logic to handle
 * transient failures when the debugger hasn't fully settled.
 */
export class DebuggingHandler implements IDebuggingHandler {
    private readonly numNextLines: number = 3;
    private readonly executionDelay: number = 300; // ms to wait for debugger updates
    private readonly timeoutInSeconds: number;
    private readonly operationQueue = new OperationQueue();

    // Retry configuration for read operations (get_variables, evaluate_expression)
    private readonly maxRetries: number = 3;
    private readonly retryDelayMs: number = 500;

    constructor(
        private readonly executor: IDebuggingExecutor,
        private readonly configManager: IDebugConfigurationManager,
        timeoutInSeconds: number
    ) {
        this.timeoutInSeconds = timeoutInSeconds;
    }

    /**
     * Get the configured state update delay from VSCode settings
     */
    private getStateUpdateDelay(): number {
        const config = vscode.workspace.getConfiguration('debugmcp');
        return config.get<number>('stateUpdateDelayMs', 300);
    }

    /**
     * Get the configured continue observation window from VSCode settings
     */
    private getContinueObservationWindowMs(): number {
        const config = vscode.workspace.getConfiguration('debugmcp');
        return config.get<number>('continueObservationWindowMs', CONTINUE_DEFAULT_OBSERVATION_WINDOW_MS);
    }

    /**
     * Get the configured step observation timeout from VSCode settings
     */
    private getStepObservationTimeoutMs(): number {
        const config = vscode.workspace.getConfiguration('debugmcp');
        return config.get<number>('stepObservationTimeoutMs', STEP_DEFAULT_OBSERVATION_TIMEOUT_MS);
    }

    /**
     * Helper: create an abort-aware delay that rejects if the signal fires.
     */
    private abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) {
            return Promise.reject(new Error('Operation was cancelled'));
        }
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            if (signal) {
                const onAbort = () => {
                    clearTimeout(timer);
                    reject(new Error('Operation was cancelled'));
                };
                signal.addEventListener('abort', onAbort, { once: true });
            }
        });
    }

    /**
     * Helper: throw if the signal has been aborted.
     */
    private checkAborted(signal?: AbortSignal): void {
        if (signal?.aborted) {
            throw new Error('Operation was cancelled');
        }
    }

    /**
     * Helper: execute an async operation with automatic retries.
     * Used for read operations (get_variables, evaluate_expression) that may fail
     * transiently when the debugger state hasn't fully settled.
     */
    private async withRetry<T>(operationName: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        let lastError: Error | undefined;
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            this.checkAborted(signal);
            try {
                return await operation();
            } catch (error) {
                lastError = error instanceof Error ? error : new Error(String(error));
                if (attempt < this.maxRetries) {
                    const delay = this.retryDelayMs * Math.pow(2, attempt); // exponential: 500, 1000, 2000
                    logger.info(`[Retry] ${operationName} failed (attempt ${attempt + 1}/${this.maxRetries + 1}), retrying in ${delay}ms: ${lastError.message}`);
                    await this.abortableDelay(delay, signal);
                }
            }
        }
        throw lastError ?? new Error(`${operationName} failed after ${this.maxRetries + 1} attempts`);
    }

    /**
     * Start a debugging session
     */
    public async handleStartDebugging(args: {
        fileFullPath: string;
        workingDirectory: string;
        testName?: string;
        configurationName?: string;
        processName?: string;
        processId?: number;
    }, signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('start_debugging', async () => {
            const { fileFullPath, workingDirectory, testName, configurationName, processName, processId } = args;

            try {
                let selectedConfigName = configurationName ?? await this.configManager.promptForConfiguration(workingDirectory);

                // Get debug configuration from launch.json or create default
                const debugConfig = await this.configManager.getDebugConfig(
                    workingDirectory,
                    fileFullPath,
                    selectedConfigName,
                    testName
                );

                // If processId or processName is provided, resolve PID and override config for attach mode
                if (processId !== undefined || processName) {
                    let resolvedPid: number;

                    if (processId !== undefined) {
                        // Direct PID takes precedence
                        resolvedPid = processId;
                        logger.info(`Using explicit processId: ${resolvedPid}`);
                    } else {
                        // Resolve process name to PID
                        const processInfo = resolveProcessByName(processName!);
                        resolvedPid = processInfo.pid;
                    }

                    debugConfig.request = 'attach';
                    debugConfig.processId = String(resolvedPid);
                    logger.info(`Configured attach mode with PID ${resolvedPid}`);
                }

                const started = await this.executor.startDebugging(workingDirectory, debugConfig);
                if (started) {
                    // Wait for debug session to become active using exponential backoff
                    const sessionActive = await this.waitForActiveDebugSession(signal);
                    
                    if (!sessionActive) {
                        throw new Error('Debug session started but failed to become active within timeout period');
                    }

                    this.checkAborted(signal);

                    // return also the current state
                    const configInfo = selectedConfigName ? ` using configuration '${selectedConfigName}'` : ' with default configuration';
                    const testInfo = testName ? ` (test: ${testName})` : '';
                    const currentState = await this.executor.getCurrentDebugState(this.numNextLines);
                    return `Debug session started successfully for: ${fileFullPath}${configInfo}${testInfo}. Current state: ${currentState.toString()}`;
                } else {
                    throw new Error('Failed to start debug session. Make sure the appropriate language extension is installed.');
                }
            } catch (error) {
                throw new Error(`Error starting debug session: ${error}`);
            }
        }, signal);
    }

    /**
     * Stop the current debugging session
     */
    public async handleStopDebugging(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('stop_debugging', async () => {
            try {
                if (!(await this.executor.hasActiveSession())) {
                    return 'No active debug session to stop';
                }

                await this.executor.stopDebugging();

                // Add drill-down reminder
                return 'Debug session stopped successfully\n\n' + this.getRootCauseAnalysisCheckpointMessage();
            } catch (error) {
                throw new Error(`Error stopping debug session: ${error}`);
            }
        }, signal);
    }

    /**
     * Clear all breakpoints
     */
    public async handleClearAllBreakpoints(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('clear_all_breakpoints', async () => {
            try {
                const breakpointCount = this.executor.getBreakpoints().length;
                
                if (breakpointCount === 0) {
                    return 'No breakpoints to clear';
                }

                this.executor.clearAllBreakpoints();
                return `Successfully cleared ${breakpointCount} breakpoint(s)`;
            } catch (error) {
                throw new Error(`Error clearing breakpoints: ${error}`);
            }
        }, signal);
    }

    /**
     * Execute step over command(s)
     */
    public async handleStepOver(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('step_over', async () => {
            try {
                if (!(await this.executor.hasActiveSession())) {
                    throw new Error('Debug session is not ready. Please wait for initialization to complete.');
                }

                // Get the state before executing the command.
                // Snapshot the DAP stop-event count BEFORE issuing the command so
                // we can detect a re-pause even when the new pause location is
                // identical to the old one (e.g. a breakpoint hit every frame).
                const beforeState = await this.executor.getCurrentDebugState(this.numNextLines);
                const beforeStopCount = this.executor.getStopEventCount();

                await this.executor.stepOver();

                // Wait for debugger state to change
                const afterState = await this.waitForStateChange(beforeState, signal, beforeStopCount);

                // If state hasn't changed and session is still active, the
                // step observation window expired without hitting a breakpoint.
                if (!this.hasStateChanged(beforeState, afterState) && afterState.sessionActive) {
                    const windowSeconds = Math.round(this.getStepObservationTimeoutMs() / 1000);
                    return JSON.stringify({
                        message: `Step completed but no breakpoint was hit within the ${windowSeconds}s observation window. Execution appears to be still running. Use get_debug_state to re-check.`,
                        state: afterState.toJSON(),
                    }, null, 2);
                }

                return afterState.toString();
            } catch (error) {
                throw new Error(`Error executing step over: ${error}`);
            }
        }, signal);
    }

    /**
     * Execute step into command
     */
    public async handleStepInto(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('step_into', async () => {
            try {
                if (!(await this.executor.hasActiveSession())) {
                    throw new Error('Debug session is not ready. Please wait for initialization to complete.');
                }

                // Get the state before executing the command
                const beforeState = await this.executor.getCurrentDebugState(this.numNextLines);
                const beforeStopCount = this.executor.getStopEventCount();

                await this.executor.stepInto();

                // Wait for debugger state to change
                const afterState = await this.waitForStateChange(beforeState, signal, beforeStopCount);

                if (!this.hasStateChanged(beforeState, afterState) && afterState.sessionActive) {
                    const windowSeconds = Math.round(this.getStepObservationTimeoutMs() / 1000);
                    return JSON.stringify({
                        message: `Step completed but no breakpoint was hit within the ${windowSeconds}s observation window. Execution appears to be still running. Use get_debug_state to re-check.`,
                        state: afterState.toJSON(),
                    }, null, 2);
                }

                return afterState.toString();
            } catch (error) {
                throw new Error(`Error executing step into: ${error}`);
            }
        }, signal);
    }

    /**
     * Execute step out command
     */
    public async handleStepOut(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('step_out', async () => {
            try {
                if (!(await this.executor.hasActiveSession())) {
                    throw new Error('Debug session is not ready. Please wait for initialization to complete.');
                }

                // Get the state before executing the command
                const beforeState = await this.executor.getCurrentDebugState(this.numNextLines);
                const beforeStopCount = this.executor.getStopEventCount();

                await this.executor.stepOut();

                // Wait for debugger state to change
                const afterState = await this.waitForStateChange(beforeState, signal, beforeStopCount);

                if (!this.hasStateChanged(beforeState, afterState) && afterState.sessionActive) {
                    const windowSeconds = Math.round(this.getStepObservationTimeoutMs() / 1000);
                    return JSON.stringify({
                        message: `Step completed but no breakpoint was hit within the ${windowSeconds}s observation window. Execution appears to be still running. Use get_debug_state to re-check.`,
                        state: afterState.toJSON(),
                    }, null, 2);
                }

                return afterState.toString();
            } catch (error) {
                throw new Error(`Error executing step out: ${error}`);
            }
        }, signal);
    }

    /**
     * Continue execution
     */
    public async handleContinue(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('continue_execution', async () => {
            try {
                if (!(await this.executor.hasActiveSession())) {
                    throw new Error('Debug session is not ready. Please wait for initialization to complete.');
                }

                // Get the state before executing the command.
                // Snapshot the DAP stop-event count BEFORE issuing continue so
                // we can detect a re-pause even when the new pause location is
                // identical to the old one (e.g. a breakpoint hit every frame,
                // which previously caused continue_execution to hang until the
                // operation timeout).
                const beforeState = await this.executor.getCurrentDebugState(this.numNextLines);
                const beforeStopCount = this.executor.getStopEventCount();
                const beforeContinuedCount = this.executor.getContinuedEventCount();

                await this.executor.continue();

                const continueResult = await this.waitForContinueOutcome(
                    beforeState,
                    signal,
                    beforeStopCount,
                    beforeContinuedCount
                );

                return JSON.stringify(continueResult, null, 2);
            } catch (error) {
                throw new Error(`Error executing continue: ${error}`);
            }
        }, signal);
    }

    /**
     * Get the latest debugger state without mutating execution.
     */
    public async handleGetDebugState(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('get_debug_state', async () => {
            this.checkAborted(signal);
            const state = await this.executor.getCurrentDebugState(this.numNextLines);
            return state.toString();
        }, signal);
    }

    /**
     * Restart the debugging session
     */
    public async handleRestart(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('restart_debugging', async () => {
            try {
                if (!(await this.executor.hasActiveSession())) {
                    throw new Error('No active debug session to restart');
                }

                await this.executor.restart();

                // Wait for debugger to restart
                await this.abortableDelay(this.executionDelay, signal);

                return 'Debug session restarted successfully';
            } catch (error) {
                throw new Error(`Error restarting debug session: ${error}`);
            }
        }, signal);
    }

    /**
     * Add a breakpoint at specified location
     */
    public async handleAddBreakpoint(args: { fileFullPath: string; lineContent: string }, signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('add_breakpoint', async () => {
            const { fileFullPath, lineContent } = args;
            
            try {
                // Find the line number containing the line content
                const document = await vscode.workspace.openTextDocument(vscode.Uri.file(fileFullPath));
                const text = document.getText();
                const lines = text.split(/\r?\n/);
                const matchingLineNumbers: number[] = [];
                
                for (let i = 0; i < lines.length; i++) {
                    if (lines[i].includes(lineContent)) {
                        matchingLineNumbers.push(i + 1); // Convert to 1-based line numbers
                    }
                }
                
                if (matchingLineNumbers.length === 0) {
                    throw new Error(`Could not find any lines containing: ${lineContent}`);
                }
                
                const uri = vscode.Uri.file(fileFullPath);
                
                // Add breakpoints to all matching lines
                for (const lineNumber of matchingLineNumbers) {
                    await this.executor.addBreakpoint(uri, lineNumber);
                }
                
                if (matchingLineNumbers.length === 1) {
                    return `Breakpoint added at ${fileFullPath}:${matchingLineNumbers[0]}`;
                } else {
                    const linesList = matchingLineNumbers.join(', ');
                    return `Breakpoints added at ${matchingLineNumbers.length} locations in ${fileFullPath}: lines ${linesList}`;
                }
            } catch (error) {
                throw new Error(`Error adding breakpoint: ${error}`);
            }
        }, signal);
    }

    /**
     * Remove a breakpoint from specified location
     */
    public async handleRemoveBreakpoint(args: { fileFullPath: string; line: number }, signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('remove_breakpoint', async () => {
            const { fileFullPath, line } = args;
            
            try {
                const uri = vscode.Uri.file(fileFullPath);
                
                // Check if breakpoint exists at this location
                const breakpoints = this.executor.getBreakpoints();
                const existingBreakpoint = breakpoints.find(bp => {
                    if (bp instanceof vscode.SourceBreakpoint) {
                        return bp.location.uri.toString() === uri.toString() && 
                               bp.location.range.start.line === line - 1;
                    }
                    return false;
                });
                
                if (!existingBreakpoint) {
                    return `No breakpoint found at ${fileFullPath}:${line}`;
                }
                
                await this.executor.removeBreakpoint(uri, line);
                return `Breakpoint removed from ${fileFullPath}:${line}`;
            } catch (error) {
                throw new Error(`Error removing breakpoint: ${error}`);
            }
        }, signal);
    }

    /**
     * List all active breakpoints
     */
    public async handleListBreakpoints(signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('list_breakpoints', async () => {
            try {
                const breakpoints = this.executor.getBreakpoints();
                
                if (breakpoints.length === 0) {
                    return 'No breakpoints currently set';
                }

                let breakpointList = 'Active Breakpoints:\n';
                breakpoints.forEach((bp, index) => {
                    if (bp instanceof vscode.SourceBreakpoint) {
                        const fileName = bp.location.uri.fsPath.split(/[/\\]/).pop();
                        const line = bp.location.range.start.line + 1;
                        breakpointList += `${index + 1}. ${fileName}:${line}\n`;
                    } else if (bp instanceof vscode.FunctionBreakpoint) {
                        breakpointList += `${index + 1}. Function: ${bp.functionName}\n`;
                    }
                });

                return breakpointList;
            } catch (error) {
                throw new Error(`Error listing breakpoints: ${error}`);
            }
        }, signal);
    }

    /**
     * Get variables from current debug context.
     * Includes automatic retry logic since the debugger may not have fully settled
     * after a step/continue operation, especially when requests arrive rapidly.
     */
    public async handleGetVariables(args: { scope?: 'local' | 'global' | 'all' }, signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('get_variables', async () => {
            const { scope = 'all' } = args;

            return this.withRetry('get_variables', async () => {
                if (!(await this.executor.hasActiveSession())) {
                    throw new Error('Debug session is not ready. Start debugging first and ensure execution is paused.');
                }

                const activeStackItem = vscode.debug.activeStackItem;
                if (!activeStackItem || !('frameId' in activeStackItem)) {
                    throw new Error('No active stack frame. Make sure execution is paused at a breakpoint.');
                }

                const variablesData = await this.executor.getVariables(activeStackItem.frameId, scope);
                
                if (!variablesData.scopes || variablesData.scopes.length === 0) {
                    return 'No variable scopes available at current execution point.';
                }

                let variablesInfo = 'Variables:\n==========\n\n';

                for (const scopeItem of variablesData.scopes) {
                    variablesInfo += `${scopeItem.name}:\n`;
                    
                    if (scopeItem.error) {
                        variablesInfo += `  Error retrieving variables: ${scopeItem.error}\n`;
                    } else if (scopeItem.variables && scopeItem.variables.length > 0) {
                        for (const variable of scopeItem.variables) {
                            variablesInfo += `  ${variable.name}: ${variable.value}`;
                            if (variable.type) {
                                variablesInfo += ` (${variable.type})`;
                            }
                            variablesInfo += '\n';
                        }
                    } else {
                        variablesInfo += '  No variables in this scope\n';
                    }
                    
                    variablesInfo += '\n';
                }

                return variablesInfo;
            }, signal);
        }, signal);
    }

    /**
     * Evaluate an expression in current debug context.
     * Includes automatic retry logic since the debugger may not have fully settled.
     */
    public async handleEvaluateExpression(args: { expression: string }, signal?: AbortSignal): Promise<string> {
        return this.operationQueue.enqueue('evaluate_expression', async () => {
            const { expression } = args;

            return this.withRetry('evaluate_expression', async () => {
                if (!(await this.executor.hasActiveSession())) {
                    throw new Error('Debug session is not ready. Start debugging first and ensure execution is paused.');
                }

                const activeStackItem = vscode.debug.activeStackItem;
                if (!activeStackItem || !('frameId' in activeStackItem)) {
                    throw new Error('No active stack frame. Make sure execution is paused at a breakpoint.');
                }

                const response = await this.executor.evaluateExpression(expression, activeStackItem.frameId);

                if (response && response.result !== undefined) {
                    let resultText = `Expression: ${expression}\n`;
                    resultText += `Result: ${response.result}`;
                    if (response.type) {
                        resultText += ` (${response.type})`;
                    }

                    return resultText;
                } else {
                    throw new Error('Failed to evaluate expression');
                }
            }, signal);
        }, signal);
    }

    /**
     * Get current debug state
     */
    public async getCurrentDebugState(): Promise<DebugState> {
        return await this.executor.getCurrentDebugState(this.numNextLines);
    }

    /**
     * Check if debugging session is active
     */
    public async isDebuggingActive(): Promise<boolean> {
        return await this.executor.hasActiveSession();
    }

    /**
     * Wait for debug session to become active using exponential backoff starting from 1 second
     */
    private async waitForActiveDebugSession(signal?: AbortSignal): Promise<boolean> {
        const baseDelay = 1000; // Start with 1 second
        const maxDelay = 10000; // Cap at 10 seconds

        const startTime = Date.now();
        let attempt = 0;

        while (Date.now() - startTime < this.timeoutInSeconds * 1000) {
            this.checkAborted(signal);

            if (await this.executor.hasActiveSession()) {
                logger.info('Debug session is now active!');
                return true;
            }

            logger.info(`[Attempt ${attempt + 1}] Waiting for debug session to become active...`);

            // Calculate delay using exponential backoff with jitter
            const delay = Math.min(baseDelay * Math.pow(2, attempt), maxDelay);
            const jitteredDelay = delay + Math.random() * 200; // Add up to 200ms jitter

            await this.abortableDelay(jitteredDelay, signal);
            attempt++;
        }

        return false; // Timeout reached
    }

    /**
     * Wait for debugger state to change from the initial state using exponential backoff.
     *
     * State change is detected via either:
     *   1. A DAP `stopped` event observed since the command was issued
     *      (`beforeStopCount`). This is the ONLY reliable signal when the
     *      debugger re-pauses at the exact same location (e.g. a breakpoint
     *      inside a render loop hit every frame) — the location-based
     *      comparison in `hasStateChanged()` cannot distinguish that case
     *      from "never resumed", and previously caused `continue_execution`
     *      to poll until the operation timeout.
     *   2. Location/frame fields moving (`hasStateChanged`). Kept as a
     *      fallback because `stepOver` etc. may not always produce a fresh
     *      `stopped` event that we observe in time on every adapter.
     */
    private async waitForStateChange(beforeState: DebugState, signal?: AbortSignal, beforeStopCount?: number): Promise<DebugState> {
        const stepTimeoutMs = this.getStepObservationTimeoutMs();
        const baseDelay = 1000; // Start with 1 second
        const maxDelay = 1000; // Cap at 1 second
        const startTime = Date.now();
        let attempt = 0;

        // Add initial delay to allow debugger to update its state
        // This prevents reading stale state immediately after executing a debug command
        // The delay is configurable via debugmcp.stateUpdateDelayMs setting
        const stateUpdateDelay = this.getStateUpdateDelay();
        await this.abortableDelay(stateUpdateDelay, signal);

        while (Date.now() - startTime < stepTimeoutMs) {
            this.checkAborted(signal);

            // Authoritative re-pause signal: DAP `stopped` event count went up.
            // Check this BEFORE reading location info so we don't get tripped up
            // by the transient "activeStackItem is momentarily null while
            // debugger is between stops" window that the location comparison
            // explicitly ignores.
            if (beforeStopCount !== undefined) {
                const currentStopCount = this.executor.getStopEventCount();
                if (currentStopCount > beforeStopCount) {
                    logger.info(`[StateChange] Detected DAP stopped event (stopCount ${beforeStopCount} -> ${currentStopCount}), re-pause confirmed.`);
                    return await this.executor.getCurrentDebugState(this.numNextLines);
                }
            }

            const currentState = await this.executor.getCurrentDebugState(this.numNextLines);

            if (this.hasStateChanged(beforeState, currentState)) {
                return currentState;
            }

            // If session ended, return immediately
            if (!currentState.sessionActive) {
                return currentState;
            }

            logger.info(`[Attempt ${attempt + 1}] Waiting for debugger state to change...`);

            // Calculate delay using exponential backoff with jitter (same as waitForActiveDebugSession)
            const delay = Math.min(baseDelay * Math.pow(2, attempt), maxDelay);
            const jitteredDelay = delay + Math.random() * 200; // Add up to 200ms jitter

            await this.abortableDelay(jitteredDelay, signal);
            attempt++;
        }

        // If we timeout, return the current state (might be unchanged)
        logger.info(`Step observation timed out after ${Math.round(stepTimeoutMs / 1000)}s, returning current state`);
        return await this.executor.getCurrentDebugState(this.numNextLines);
    }

    /**
     * Observe the immediate result of a continue request without blocking until
     * the next future breakpoint forever. This avoids ambiguous client-side
     * request timeouts for programs that simply keep running.
     */
    private async waitForContinueOutcome(
        beforeState: DebugState,
        signal: AbortSignal | undefined,
        beforeStopCount: number,
        beforeContinuedCount: number
    ): Promise<ContinueResultPayload> {
        const stateUpdateDelay = this.getStateUpdateDelay();
        const observationWindowMs = this.getContinueObservationWindowMs();
        const deadline = Date.now() + observationWindowMs;

        await this.abortableDelay(stateUpdateDelay, signal);

        while (Date.now() < deadline) {
            this.checkAborted(signal);

            const currentStopCount = this.executor.getStopEventCount();
            if (currentStopCount > beforeStopCount) {
                const pausedState = await this.executor.getCurrentDebugState(this.numNextLines);
                logger.info(`[Continue] Re-pause detected via stopped event (${beforeStopCount} -> ${currentStopCount})`);
                return this.formatContinueResult(
                    'paused',
                    'Execution resumed and paused again at a breakpoint or stop point.',
                    pausedState
                );
            }

            const currentState = await this.executor.getCurrentDebugState(this.numNextLines);
            if (!currentState.sessionActive) {
                return this.formatContinueResult(
                    'terminated',
                    'Execution resumed and the debug session finished.',
                    currentState
                );
            }

            if (this.hasStateChanged(beforeState, currentState)) {
                return this.formatContinueResult(
                    'paused',
                    'Execution resumed and paused at a different location.',
                    currentState
                );
            }

            const currentContinuedCount = this.executor.getContinuedEventCount();
            if (currentContinuedCount > beforeContinuedCount) {
                const windowSeconds = Math.round(observationWindowMs / 1000);
                return this.formatContinueResult(
                    'running',
                    `No breakpoint hit within ${windowSeconds}s observation window. Execution is still running. Use get_debug_state to check when it pauses again.`,
                    currentState
                );
            }

            await this.abortableDelay(CONTINUE_POLL_INTERVAL_MS, signal);
        }

        const windowSeconds = Math.round(observationWindowMs / 1000);
        const finalState = await this.executor.getCurrentDebugState(this.numNextLines);
        if (!finalState.sessionActive) {
            return this.formatContinueResult(
                'terminated',
                'Execution resumed and the debug session finished.',
                finalState
            );
        }

        if (this.executor.getStopEventCount() > beforeStopCount || this.hasStateChanged(beforeState, finalState)) {
            return this.formatContinueResult(
                'paused',
                `Execution paused during the ${windowSeconds}s observation window.`,
                finalState
            );
        }

        if (this.executor.getContinuedEventCount() > beforeContinuedCount || finalState.getExecutionState() === 'running') {
            return this.formatContinueResult(
                'running',
                `No breakpoint hit within ${windowSeconds}s observation window. Execution appears to be still running. Use get_debug_state to check when it pauses again.`,
                finalState
            );
        }

        return this.formatContinueResult(
            'running',
            `No breakpoint hit within ${windowSeconds}s observation window. Use get_debug_state to re-check the debugger state.`,
            finalState
        );
    }

    private formatContinueResult(status: ContinueCompletionReason, message: string, state: DebugState): ContinueResultPayload {
        return {
            status,
            message,
            state: state.toJSON(),
        };
    }

    /**
     * Determine if the debugger state has meaningfully changed
     */
    private hasStateChanged(beforeState: DebugState, afterState: DebugState): boolean {
        if (beforeState.hasLocationInfo() && !afterState.hasLocationInfo() && afterState.sessionActive) {
            return false;
        }

        // If session status changed, that's a meaningful change
        if (beforeState.sessionActive !== afterState.sessionActive) {
            return true;
        }
        
        // If session is no longer active, that's a change
        if (!afterState.sessionActive) {
            return true;
        }
        
        // If either state lacks location info, compare what we can
        if (!beforeState.hasLocationInfo() || !afterState.hasLocationInfo()) {
            // If one has location info and the other doesn't, that's a change
            return beforeState.hasLocationInfo() !== afterState.hasLocationInfo();
        }
        
        // Compare file paths - if we moved to a different file, that's a change
        if (beforeState.fileFullPath !== afterState.fileFullPath) {
            return true;
        }
        
        // Compare line numbers - if we moved to a different line, that's a change
        if (beforeState.currentLine !== afterState.currentLine) {
            return true;
        }
        
        // Compare frame names - if we moved to a different function/method, that's a change
        if (beforeState.frameName !== afterState.frameName) {
            return true;
        }
        
        // Compare frame IDs - internal frame change
        if (beforeState.frameId !== afterState.frameId) {
            return true;
        }
        
        // If we get here, no meaningful change was detected
        return false;
    }

    /**
     * Get the universal drill-down reminder message
     */
    private getRootCauseAnalysisCheckpointMessage(): string {
        return `⚠️ **ROOT CAUSE ANALYSIS CHECKPOINT**

Before concluding your debugging session:

❓ **CRITICAL QUESTION:** Have you found the ROOT CAUSE or just a SYMPTOM?

🔍 **If you only identified WHERE it went wrong:**
- Variable is null/undefined
- Function returned unexpected value  
- Error occurred at specific line
- Condition evaluated incorrectly

➡️ **You likely found a SYMPTOM - Continue debugging!**

ROOT CAUSE means understanding WHY the issue occurred in the first place, for example due to:
- Incorrect variable initialization
- Logic error in function implementation
- Missing error handling
- Faulty assumptions in conditions

REQUIRED NEXT STEPS:
1. Use 'add_breakpoint' to set breakpoints at investigation points
2. Use 'start_debugging' to trace from the beginning
3. Investigate WHY the issue occurred, not just WHAT happened
4. Repeat the process as necessary until the ROOT CAUSE is identified`;
    }
}
