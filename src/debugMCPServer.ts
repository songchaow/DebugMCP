// Copyright (c) Microsoft Corporation.

import * as vscode from 'vscode';
import { z } from 'zod';
import * as path from 'path';
import * as fs from 'fs';
import * as http from 'http';
import {
    DebuggingExecutor,
    ConfigurationManager,
    DebuggingHandler,
    IDebuggingHandler
} from '.';
import { logger } from './utils/logger';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

/**
 * Main MCP server class that exposes debugging functionality as tools and resources.
 * Uses the official @modelcontextprotocol/sdk with Streamable HTTP transport over express.
 *
 * Concurrency model:
 * - Each HTTP POST to /mcp creates a per-request McpServer + Transport pair (stateless mode)
 * - All per-request McpServer instances share the same DebuggingHandler
 * - The DebuggingHandler internally queues all debugging operations for serial execution
 * - This avoids the need for a connection mutex and prevents close() from killing in-flight requests
 */
export class DebugMCPServer {
    private httpServer: http.Server | null = null;
    private port: number;
    private initialized: boolean = false;
    private debuggingHandler: IDebuggingHandler;
    private requestCounter: number = 0;

    constructor(port: number, timeoutInSeconds: number) {
        // Initialize the debugging components with dependency injection
        const executor = new DebuggingExecutor();
        const configManager = new ConfigurationManager();
        this.debuggingHandler = new DebuggingHandler(executor, configManager, timeoutInSeconds);
        this.port = port;
    }

    /**
     * Initialize the MCP server
     */
    async initialize() {
        if (this.initialized) {
            return;
        }

        this.initialized = true;
    }

    /**
     * Extract the tool name from a JSON-RPC request body for logging purposes.
     */
    private extractToolName(body: any): string {
        try {
            const msg = Array.isArray(body) ? body[0] : body;
            if (msg?.method === 'tools/call') {
                return msg.params?.name ?? 'unknown_tool';
            }
            return msg?.method ?? 'unknown_method';
        } catch {
            return 'parse_error';
        }
    }

    /**
     * Create a per-request McpServer instance with all tools and resources registered.
     * Each request gets its own McpServer to avoid close() killing in-flight requests.
     * The underlying DebuggingHandler (with its OperationQueue) is shared across all instances.
     */
    private createMcpServer(): McpServer {
        const server = new McpServer({
            name: 'debugmcp',
            version: '1.0.0',
        });

        this.registerTools(server);
        this.registerResources(server);
        return server;
    }

    /**
     * Register MCP tools on the given server instance, delegating to the shared debugging handler
     */
    private registerTools(server: McpServer) {
        // Get debug instructions tool (for clients that don't support MCP resources like GitHub Copilot)
        server.registerTool('get_debug_instructions', {
            description: 'Get the debugging guide with step-by-step instructions for effective debugging. ' +
                'Returns comprehensive guidance including breakpoint strategies, root cause analysis framework, ' +
                'and best practices. Call this before starting a debug session.',
        }, async () => {
            const content = await this.loadMarkdownFile('agent-resources/debug_instructions.md');
            return { content: [{ type: 'text' as const, text: content }] };
        });

        // Start debugging tool
        server.registerTool('start_debugging', {
            description: 'IMPORTANT DEBUGGING TOOL - Start a debug session for a code file' +
                '\n\nUSE THIS WHEN:' +
                '\n• Any bug, error, or unexpected behavior occurs' +
                '\n• Asked to debug a unit test' +
                '\n• Variables have wrong/null values' +
                '\n• Functions return incorrect results' +
                '\n• Code behaves differently than expected' +
                '\n• User reports "it doesn\'t work"' +
                '\n\n⚠️ CRITICAL: Before using this tool, first call get_debug_instructions or read debugmcp://docs/debug_instructions resource!',
            inputSchema: {
                fileFullPath: z.string().describe('Full path to the source code file to debug'),
                workingDirectory: z.string().describe('Working directory for the debug session'),
                testName: z.string().optional().describe(
                    'Name of a specific test name to debug. ' +
                    'Only provide this when debugging a single test method. ' +
                    'Leave empty to debug the entire file or test class.'
                ),
                configurationName: z.string().optional().describe(
                    'Name of a specific debug configuration from launch.json to use. ' +
                    'Leave empty to be prompted to select a configuration interactively.'
                ),
                processName: z.string().optional().describe(
                    'Name of the process to attach to (e.g. "node", "python", "java"). ' +
                    'When provided, the debugger will resolve the name to a PID and attach automatically. ' +
                    'If multiple processes match, an error with the list of matching processes is returned ' +
                    'so you can retry with a more specific name or use processId instead.'
                ),
                processId: z.number().optional().describe(
                    'Exact PID of the process to attach to. Use this when processName matches multiple ' +
                    'processes and you need to specify the exact one. Takes precedence over processName.'
                ),
            },
        }, async (args: { fileFullPath: string; workingDirectory: string; testName?: string; configurationName?: string; processName?: string; processId?: number }, extra) => {
            const result = await this.debuggingHandler.handleStartDebugging(args, extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Stop debugging tool
        server.registerTool('stop_debugging', {
            description: 'Stop the current debug session',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleStopDebugging(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Step over tool
        server.registerTool('step_over', {
            description: 'Execute the current line of code without diving into it.',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleStepOver(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Step into tool
        server.registerTool('step_into', {
            description: 'Dive into the current line of code.',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleStepInto(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Step out tool
        server.registerTool('step_out', {
            description: 'Step out of the current function',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleStepOut(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Continue execution tool
        server.registerTool('continue_execution', {
            description: 'Resume program execution and observe whether it pauses again at a breakpoint, finishes, or keeps running. Returns within the configured observation window (default 15s) — no more hanging until global timeout. If still running with no breakpoint hit, a friendly status is returned.',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleContinue(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Get current debug state tool
        server.registerTool('get_debug_state', {
            description: 'Get the latest debugger state without changing execution. Use this after continue_execution to check whether the session is paused, still running, or has terminated.',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleGetDebugState(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Restart debugging tool
        server.registerTool('restart_debugging', {
            description: 'Restart the debug session from the beginning with the same configuration.',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleRestart(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Add breakpoint tool
        server.registerTool('add_breakpoint', {
            description: 'Set a breakpoint to pause execution at a critical line of code. Essential for debugging: pause before potential errors, examine state at decision points, or verify code paths. Breakpoints let you inspect variables and control flow at exact moments.',
            inputSchema: {
                fileFullPath: z.string().describe('Full path to the file'),
                lineContent: z.string().describe('Line content'),
            },
        }, async (args: { fileFullPath: string; lineContent: string }, extra) => {
            const result = await this.debuggingHandler.handleAddBreakpoint(args, extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Remove breakpoint tool
        server.registerTool('remove_breakpoint', {
            description: 'Remove a breakpoint that is no longer needed.',
            inputSchema: {
                fileFullPath: z.string().describe('Full path to the file'),
                line: z.number().describe('Line number (1-based)'),
            },
        }, async (args: { fileFullPath: string; line: number }, extra) => {
            const result = await this.debuggingHandler.handleRemoveBreakpoint(args, extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Clear all breakpoints tool
        server.registerTool('clear_all_breakpoints', {
            description: 'Clear all breakpoints at once. Use this after verifying the root cause to clean up before moving on to the next task.',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleClearAllBreakpoints(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // List breakpoints tool
        server.registerTool('list_breakpoints', {
            description: 'View all currently set breakpoints across all files.',
        }, async (extra) => {
            const result = await this.debuggingHandler.handleListBreakpoints(extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Get variables tool
        server.registerTool('get_variables_values', {
            description: 'Inspect all variable values at the current execution point. This is your window into program state - see what data looks like at runtime, verify assumptions, identify unexpected values, and understand why code behaves as it does.',
            inputSchema: {
                scope: z.enum(['local', 'global', 'all']).optional().describe("Variable scope: 'local', 'global', or 'all'"),
            },
        }, async (args: { scope?: 'local' | 'global' | 'all' }, extra) => {
            const result = await this.debuggingHandler.handleGetVariables(args, extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });

        // Evaluate expression tool
        server.registerTool('evaluate_expression', {
            description: 'Powerful runtime expression evaluator: Test hypotheses, check computed values, call methods, or inspect object properties in the live debug context. Goes beyond simple variable inspection - evaluate any valid expression in the target language.',
            inputSchema: {
                expression: z.string().describe('Expression to evaluate in the current programming language context'),
            },
        }, async (args: { expression: string }, extra) => {
            const result = await this.debuggingHandler.handleEvaluateExpression(args, extra.signal);
            return { content: [{ type: 'text' as const, text: result }] };
        });
    }

    /**
     * Register MCP resources on the given server instance for documentation
     */
    private registerResources(server: McpServer) {
        // Add MCP resources for debugging documentation
        server.registerResource('Debugging Instructions Guide', 'debugmcp://docs/debug_instructions', {
            description: 'Step-by-step instructions for debugging with DebugMCP',
            mimeType: 'text/markdown',
        }, async (uri: URL) => {
            const content = await this.loadMarkdownFile('agent-resources/debug_instructions.md');
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'text/markdown',
                    text: content,
                }]
            };
        });

        // Add language-specific resources
        const languages = ['python', 'javascript', 'java', 'csharp'];
        const languageTitles: Record<string, string> = {
            'python': 'Python Debugging Tips',
            'javascript': 'JavaScript Debugging Tips',
            'java': 'Java Debugging Tips',
            'csharp': 'C# Debugging Tips'
        };

        languages.forEach(language => {
            server.registerResource(
                languageTitles[language],
                `debugmcp://docs/troubleshooting/${language}`,
                {
                    description: `Debugging tips specific to ${language}`,
                    mimeType: 'text/markdown',
                },
                async (uri: URL) => {
                    const content = await this.loadMarkdownFile(`agent-resources/troubleshooting/${language}.md`);
                    return {
                        contents: [{
                            uri: uri.href,
                            mimeType: 'text/markdown',
                            text: content,
                        }]
                    };
                }
            );
        });
    }

    /**
     * Load content from a Markdown file in the docs directory
     */
    private async loadMarkdownFile(relativePath: string): Promise<string> {
        try {
            // Get the extension's installation directory
            const extensionPath = __dirname; // This points to the compiled extension's directory
            const docsPath = path.join(extensionPath, '..', 'docs', relativePath);

            console.log(`Loading markdown file from: ${docsPath}`);

            // Read the file content
            const content = await fs.promises.readFile(docsPath, 'utf8');
            console.log(`Successfully loaded ${relativePath}, content length: ${content.length}`);

            return content;
        } catch (error) {
            console.error(`Failed to load ${relativePath}:`, error);
            return `Error loading documentation from ${relativePath}: ${error}`;
        }
    }

    /**
     * Check if the server is already running
     */
    private async isServerRunning(): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            const request = http.request({
                hostname: 'localhost',
                port: this.port,
                path: '/',
                method: 'GET',
                timeout: 1000
            }, () => {
                resolve(true); // Server is responding
            });

            request.on('error', () => {
                resolve(false); // Server is not running
            });

            request.on('timeout', () => {
                request.destroy();
                resolve(false); // Server is not responding
            });

            request.end();
        });
    }

    /**
     * Start the MCP server with SSE transport over HTTP
     */
    async start(): Promise<void> {
        // First check if server is already running
        const isRunning = await this.isServerRunning();
        if (isRunning) {
            logger.info(`DebugMCP server is already running on port ${this.port}`);
            return;
        }

        try {
            logger.info(`Starting DebugMCP server on port ${this.port}...`);

            // Dynamically import express (ES module)
            const expressModule = await import('express');
            const express = expressModule.default;
            const app = express();

            // Parse JSON body for incoming requests
            app.use(express.json());

            // Streamable HTTP endpoint — handles MCP protocol messages
            // Each request gets its own McpServer + Transport pair (stateless mode).
            // This follows the SDK's recommended pattern for stateless servers and
            // prevents concurrent requests from killing each other's connections.
            app.post('/mcp', async (req: any, res: any) => {
                const requestId = ++this.requestCounter;
                const toolName = this.extractToolName(req.body);
                logger.info(`[Req#${requestId}] New MCP request received (${toolName})`);

                const server = this.createMcpServer();
                const transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: undefined, // Stateless mode - no session management
                });

                // Clean up transport and server when response closes
                res.on('close', () => {
                    const finished = res.writableFinished;
                    transport.close();
                    server.close();
                    logger.info(`[Req#${requestId}] MCP transport closed (${toolName}, writableFinished=${finished})`);
                });

                try {
                    await server.connect(transport);
                    await transport.handleRequest(req, res, req.body);
                    logger.info(`[Req#${requestId}] handleRequest returned (${toolName})`);
                } catch (error) {
                    logger.error(`[Req#${requestId}] Error handling MCP request (${toolName})`, error);
                    if (!res.headersSent) {
                        res.status(500).json({
                            jsonrpc: '2.0',
                            error: {
                                code: -32603,
                                message: 'Internal server error',
                            },
                            id: null,
                        });
                    }
                }
            });

            // Legacy SSE endpoint for backward compatibility
            // Redirects to the new /mcp endpoint with appropriate headers
            app.get('/sse', async (req: any, res: any) => {
                res.status(410).json({ 
                    error: 'SSE endpoint deprecated', 
                    message: 'Please use POST /mcp endpoint instead',
                    newEndpoint: '/mcp'
                });
            });

            // Start HTTP server
            await new Promise<void>((resolve, reject) => {
                this.httpServer = app.listen(this.port, () => {
                    resolve();
                });
                this.httpServer.on('error', reject);
            });

            logger.info(`DebugMCP server started successfully on port ${this.port}`);

        } catch (error) {
            logger.error(`Failed to start DebugMCP server`, error);
            throw new Error(`Failed to start DebugMCP server: ${error}`);
        }
    }

    /**
     * Stop the MCP server
     */
    async stop() {
        // Close the HTTP server
        if (this.httpServer) {
            await new Promise<void>((resolve) => {
                this.httpServer!.close(() => resolve());
            });
            this.httpServer = null;
        }

        logger.info('DebugMCP server stopped');
    }

    /**
     * Get the server endpoint
     */
    getEndpoint(): string {
        return `http://localhost:${this.port}`;
    }

    /**
     * Get the debugging handler (for testing purposes)
     */
    getDebuggingHandler(): IDebuggingHandler {
        return this.debuggingHandler;
    }

    /**
     * Check if the server is initialized
     */
    isInitialized(): boolean {
        return this.initialized;
    }
}