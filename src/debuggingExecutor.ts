// Copyright (c) Microsoft Corporation.

import * as vscode from 'vscode';
import { DebugState, StackFrame } from './debugState';
import { logger } from './utils/logger';

/**
 * Interface for debugging execution operations
 */
export interface IDebuggingExecutor {
    startDebugging(workingDirectory: string, config: vscode.DebugConfiguration): Promise<boolean>;
    stopDebugging(session?: vscode.DebugSession): Promise<void>;
    stepOver(): Promise<void>;
    stepInto(): Promise<void>;
    stepOut(): Promise<void>;
    continue(): Promise<void>;
    restart(): Promise<void>;
    addBreakpoint(uri: vscode.Uri, line: number): Promise<void>;
    removeBreakpoint(uri: vscode.Uri, line: number): Promise<void>;
    getCurrentDebugState(numNextLines: number): Promise<DebugState>;
    getVariables(frameId: number, scope?: 'local' | 'global' | 'all'): Promise<any>;
    evaluateExpression(expression: string, frameId: number): Promise<any>;
    getBreakpoints(): readonly vscode.Breakpoint[];
    clearAllBreakpoints(): void;
    hasActiveSession(): Promise<boolean>;
    getActiveSession(): vscode.DebugSession | undefined;

    /**
     * Returns the total number of DAP `stopped` events observed on the given
     * session (or the currently-active session when none is supplied) since the
     * session was created. This is the authoritative signal that the debuggee
     * has (re-)paused — it is incremented even when the debugger re-hits the
     * same breakpoint on the same line after a `continue`/`step*`, which the
     * location-based state comparison cannot distinguish from "still paused".
     */
    getStopEventCount(session?: vscode.DebugSession): number;

    /**
     * Returns the total number of DAP `continued` events observed on the given
     * session (or the currently-active session when none is supplied) since the
     * session was created. This lets callers distinguish "execution resumed and
     * is still running" from "no observable state transition happened yet".
     */
    getContinuedEventCount(session?: vscode.DebugSession): number;
}

/**
 * Responsible for executing VS Code debugging commands and managing debug sessions.
 *
 * Installs a DebugAdapterTrackerFactory on construction so that we can observe
 * DAP `stopped` / `continued` events directly. These events are the only
 * unambiguous signal that the debuggee has transitioned between running and
 * paused, which `DebuggingHandler` relies on to break out of `waitForStateChange`
 * when the program re-pauses on the *same* line as before (e.g. a breakpoint
 * that fires every frame in a render loop).
 */
export class DebuggingExecutor implements IDebuggingExecutor {
    /** Count of DAP `stopped` events per session id. */
    private readonly stopEventCounts = new Map<string, number>();
    /** Count of DAP `continued` events per session id. */
    private readonly continuedEventCounts = new Map<string, number>();
    /** Disposables created during construction — kept for completeness. */
    private readonly disposables: vscode.Disposable[] = [];

    constructor() {
        // Register a DAP tracker factory so we can count `stopped` events.
        // '*' matches every debug adapter type (python, node, lldb, coreclr, ...).
        const trackerFactory: vscode.DebugAdapterTrackerFactory = {
            createDebugAdapterTracker: (session: vscode.DebugSession) => {
                this.stopEventCounts.set(session.id, 0);
                this.continuedEventCounts.set(session.id, 0);
                return {
                    onDidSendMessage: (message: any) => {
                        // Only DAP events from the adapter to VS Code are relevant here.
                        if (message && message.type === 'event' && message.event === 'stopped') {
                            const prev = this.stopEventCounts.get(session.id) ?? 0;
                            this.stopEventCounts.set(session.id, prev + 1);
                            logger.info(`[DAP] stopped event on session ${session.id} (count=${prev + 1}, reason=${message.body?.reason ?? 'unknown'})`);
                        }

                        if (message && message.type === 'event' && message.event === 'continued') {
                            const prev = this.continuedEventCounts.get(session.id) ?? 0;
                            this.continuedEventCounts.set(session.id, prev + 1);
                            logger.info(`[DAP] continued event on session ${session.id} (count=${prev + 1})`);
                        }
                    },
                    onExit: () => {
                        this.stopEventCounts.delete(session.id);
                        this.continuedEventCounts.delete(session.id);
                    },
                    onError: (err: Error) => {
                        logger.info(`[DAP] tracker error on session ${session.id}: ${err.message}`);
                    },
                };
            },
        };

        this.disposables.push(vscode.debug.registerDebugAdapterTrackerFactory('*', trackerFactory));

        // Belt-and-braces: drop the counter when the session terminates, in
        // case onExit on the tracker is not invoked (varies by adapter).
        this.disposables.push(vscode.debug.onDidTerminateDebugSession((session) => {
            this.stopEventCounts.delete(session.id);
            this.continuedEventCounts.delete(session.id);
        }));
    }

    public getStopEventCount(session?: vscode.DebugSession): number {
        const target = session ?? vscode.debug.activeDebugSession;
        if (!target) {
            return 0;
        }
        return this.stopEventCounts.get(target.id) ?? 0;
    }

    public getContinuedEventCount(session?: vscode.DebugSession): number {
        const target = session ?? vscode.debug.activeDebugSession;
        if (!target) {
            return 0;
        }
        return this.continuedEventCounts.get(target.id) ?? 0;
    }

    /**
     * Start a debugging session
     */
    public async startDebugging(
        workingDirectory: string, 
        config: vscode.DebugConfiguration
    ): Promise<boolean> {
        try {
            if (config.type === 'coreclr') {
                // Open the specific test file instead of the workspace folder
                const testFileUri = vscode.Uri.file(config.program);
                await vscode.commands.executeCommand('vscode.open', testFileUri);
                vscode.commands.executeCommand('testing.debugCurrentFile');
                return true;
            }
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(workingDirectory));
            return await vscode.debug.startDebugging(workspaceFolder, config);
        } catch (error) {
            throw new Error(`Failed to start debugging: ${error}`);
        }
    }

    /**
     * Stop the debugging session
     */
    public async stopDebugging(session?: vscode.DebugSession): Promise<void> {
        try {
            const activeSession = session || vscode.debug.activeDebugSession;
            if (activeSession) {
                await vscode.debug.stopDebugging(activeSession);
            }
        } catch (error) {
            throw new Error(`Failed to stop debugging: ${error}`);
        }
    }

    /**
     * Execute step over command
     */
    public async stepOver(): Promise<void> {
        try {
            await vscode.commands.executeCommand('workbench.action.debug.stepOver');
        } catch (error) {
            throw new Error(`Failed to step over: ${error}`);
        }
    }

    /**
     * Execute step into command
     */
    public async stepInto(): Promise<void> {
        try {
            await vscode.commands.executeCommand('workbench.action.debug.stepInto');
        } catch (error) {
            throw new Error(`Failed to step into: ${error}`);
        }
    }

    /**
     * Execute step out command
     */
    public async stepOut(): Promise<void> {
        try {
            await vscode.commands.executeCommand('workbench.action.debug.stepOut');
        } catch (error) {
            throw new Error(`Failed to step out: ${error}`);
        }
    }

    /**
     * Execute continue command
     */
    public async continue(): Promise<void> {
        try {
            await vscode.commands.executeCommand('workbench.action.debug.continue');
        } catch (error) {
            throw new Error(`Failed to continue: ${error}`);
        }
    }

    /**
     * Execute restart command
     */
    public async restart(): Promise<void> {
        try {
            await vscode.commands.executeCommand('workbench.action.debug.restart');
        } catch (error) {
            throw new Error(`Failed to restart: ${error}`);
        }
    }

    /**
     * Add a breakpoint at specified location
     */
    public async addBreakpoint(uri: vscode.Uri, line: number): Promise<void> {
        try {
            const breakpoint = new vscode.SourceBreakpoint(
                new vscode.Location(uri, new vscode.Position(line - 1, 0))
            );
            vscode.debug.addBreakpoints([breakpoint]);
        } catch (error) {
            throw new Error(`Failed to add breakpoint: ${error}`);
        }
    }

    /**
     * Remove a breakpoint from specified location
     */
    public async removeBreakpoint(uri: vscode.Uri, line: number): Promise<void> {
        try {
            const breakpoints = vscode.debug.breakpoints.filter(bp => {
                if (bp instanceof vscode.SourceBreakpoint) {
                    return bp.location.uri.toString() === uri.toString() && 
                           bp.location.range.start.line === line - 1;
                }
                return false;
            });
            
            if (breakpoints.length > 0) {
                vscode.debug.removeBreakpoints(breakpoints);
            }
        } catch (error) {
            throw new Error(`Failed to remove breakpoint: ${error}`);
        }
    }

    /**
     * Get current debugging state
     */
    public async getCurrentDebugState(numNextLines: number = 3): Promise<DebugState> {
        const state = new DebugState();
        
        try {
            const activeSession = vscode.debug.activeDebugSession;
            if (activeSession) {
                state.sessionActive = true;
                state.updateConfigurationName(activeSession.configuration.name ?? null);
                
                const activeStackItem = vscode.debug.activeStackItem;
                if (activeStackItem && 'frameId' in activeStackItem) {
                    state.updateContext(activeStackItem.frameId, activeStackItem.threadId);
                    
                    // Extract frame name from stack frame
                    await this.extractFrameName(activeSession, activeStackItem.frameId, state);
                    
                    // Get the active editor
                    const activeEditor = vscode.window.activeTextEditor;
                    if (activeEditor) {
                        const fileName = activeEditor.document.fileName.split(/[/\\]/).pop() || '';
                        const currentLine = activeEditor.selection.active.line + 1; // 1-based line number
                        const currentLineContent = activeEditor.document.lineAt(activeEditor.selection.active.line).text.trim();
                        
                        // Get next non-empty lines
                        const nextLines = [];
                        let lineOffset = 1;
                        while (nextLines.length < numNextLines && 
                               activeEditor.selection.active.line + lineOffset < activeEditor.document.lineCount) {
                            const lineText = activeEditor.document.lineAt(activeEditor.selection.active.line + lineOffset).text.trim();
                            if (lineText.length > 0) {
                                nextLines.push(lineText);
                            }
                            lineOffset++;
                        }
                        
                        state.updateLocation(
                            activeEditor.document.fileName,
                            fileName,
                            currentLine,
                            currentLineContent,
                            nextLines
                        );
                    }
                }
            }
        } catch (error) {
            console.log('Unable to get debug state:', error);
        }
        
        // Populate breakpoints as compact "fileName:line" strings
        const breakpoints = vscode.debug.breakpoints;
        const formattedBreakpoints = breakpoints
            .filter((bp): bp is vscode.SourceBreakpoint => bp instanceof vscode.SourceBreakpoint)
            .map(bp => {
                const fileName = bp.location.uri.fsPath.split(/[/\\]/).pop() || 'unknown';
                const line = bp.location.range.start.line + 1;
                return `${fileName}:${line}`;
            });
        state.updateBreakpoints(formattedBreakpoints);

        return state;
    }

    /**
     * Extract frame name and stack trace from the current debug session
     */
    private async extractFrameName(session: vscode.DebugSession, frameId: number, state: DebugState): Promise<void> {
        try {
            // Get full stack trace (up to 50 frames)
            const stackTraceResponse = await session.customRequest('stackTrace', {
                threadId: state.threadId,
                startFrame: 0,
                levels: 50
            });

            if (stackTraceResponse?.stackFrames && stackTraceResponse.stackFrames.length > 0) {
                // Extract frame name from current frame
                const currentFrame = stackTraceResponse.stackFrames[0];
                state.updateFrameName(currentFrame.name || null);

                // Build stack trace array
                const stackTrace: StackFrame[] = stackTraceResponse.stackFrames.map((frame: any) => ({
                    name: frame.name || 'unknown',
                    source: frame.source?.path || frame.source?.name || undefined,
                    line: frame.line || undefined,
                    column: frame.column || undefined,
                }));

                state.updateStackTrace(stackTrace);
            }
        } catch (error) {
            console.log('Unable to extract stack info:', error);
            // Set empty values on error
            state.updateFrameName(null);
            state.updateStackTrace([]);
        }
    }

    /**
     * Get variables from the current debug context
     */
    public async getVariables(frameId: number, scope?: 'local' | 'global' | 'all'): Promise<any> {
        try {
            const activeSession = vscode.debug.activeDebugSession;
            if (!activeSession) {
                throw new Error('No active debug session');
            }

            const response = await activeSession.customRequest('scopes', { frameId });
            
            if (!response || !response.scopes || response.scopes.length === 0) {
                return { scopes: [] };
            }

            const filteredScopes = response.scopes.filter((scopeItem: any) => {
                if (scope === 'all') {return true;}
                const scopeName = scopeItem.name.toLowerCase();
                if (scope === 'local') {return scopeName.includes('local');}
                if (scope === 'global') {return scopeName.includes('global');}
                return true;
            });

            // Get variables for each scope
            for (const scopeItem of filteredScopes) {
                try {
                    const variablesResponse = await activeSession.customRequest('variables', {
                        variablesReference: scopeItem.variablesReference
                    });
                    scopeItem.variables = variablesResponse.variables || [];
                } catch (scopeError) {
                    scopeItem.variables = [];
                    scopeItem.error = scopeError;
                }
            }

            return { scopes: filteredScopes };
        } catch (error) {
            throw new Error(`Failed to get variables: ${error}`);
        }
    }

    /**
     * Evaluate an expression in the current debug context
     */
    public async evaluateExpression(expression: string, frameId: number): Promise<any> {
        try {
            const activeSession = vscode.debug.activeDebugSession;
            if (!activeSession) {
                throw new Error('No active debug session');
            }

            const response = await activeSession.customRequest('evaluate', {
                expression: expression,
                frameId: frameId,
                context: 'repl'
            });

            return response;
        } catch (error) {
            throw new Error(`Failed to evaluate expression: ${error}`);
        }
    }


    /**
     * Get all active breakpoints
     */
    public getBreakpoints(): readonly vscode.Breakpoint[] {
        return vscode.debug.breakpoints;
    }

    /**
     * Clear all breakpoints
     */
    public clearAllBreakpoints(): void {
        const breakpoints = vscode.debug.breakpoints;
        if (breakpoints.length > 0) {
            vscode.debug.removeBreakpoints(breakpoints);
        }
    }

    /**
     * Check if there's an active debug session that is ready for debugging operations
     */
    public async hasActiveSession(): Promise<boolean> {
        // Quick check first - no session at all
        if (!vscode.debug.activeDebugSession) {
            return false;
        }

        try {
            // Get the current debug state and check if it has location information
            // This is the most reliable way to determine if the debugger is truly ready
            const debugState = await this.getCurrentDebugState();
            
            // A session is ready when it has location info (file name and line number)
            // This means the debugger has attached and we can see where we are in the code
            return debugState.sessionActive;// && debugState.hasLocationInfo();
        } catch (error) {
            // Any error means session isn't ready (e.g., Python still initializing)
            console.log('Session readiness check failed:', error);
            return false;
        }
    }

    /**
     * Get the active debug session
     */
    public getActiveSession(): vscode.DebugSession | undefined {
        return vscode.debug.activeDebugSession;
    }
}
