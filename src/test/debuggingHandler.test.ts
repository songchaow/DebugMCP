// Copyright (c) Microsoft Corporation.

import * as assert from 'assert';
import { DebugState } from '../debugState';
import { DebuggingHandler } from '../debuggingHandler';

function createPausedState(line: number = 10): DebugState {
    const state = new DebugState();
    state.sessionActive = true;
    state.updateLocation('/test/file.js', 'file.js', line, `line ${line}`, []);
    state.updateContext(1, 1);
    state.updateFrameName('main');
    return state;
}

function createRunningState(): DebugState {
    const state = new DebugState();
    state.sessionActive = true;
    return state;
}

function createTerminatedState(): DebugState {
    return new DebugState();
}

function createMockExecutor(options?: {
    hasActiveSession?: boolean;
    continueImpl?: () => Promise<void>;
    states?: DebugState[];
    stopCounts?: number[];
    continuedCounts?: number[];
}) {
    const stateSequence = options?.states ? [...options.states] : [createPausedState()];
    const stopSequence = options?.stopCounts ? [...options.stopCounts] : [0];
    const continuedSequence = options?.continuedCounts ? [...options.continuedCounts] : [0];

    const getLast = <T>(items: T[]): T => items[items.length - 1];

    return {
        hasActiveSession: async () => options?.hasActiveSession ?? true,
        getCurrentDebugState: async () => stateSequence.length > 1 ? stateSequence.shift()! : getLast(stateSequence),
        getStopEventCount: () => stopSequence.length > 1 ? stopSequence.shift()! : getLast(stopSequence),
        getContinuedEventCount: () => continuedSequence.length > 1 ? continuedSequence.shift()! : getLast(continuedSequence),
        continue: async () => {
            await options?.continueImpl?.();
        },
        stepOver: async () => undefined,
        stepInto: async () => undefined,
        stepOut: async () => undefined,
        restart: async () => undefined,
        startDebugging: async () => true,
        stopDebugging: async () => undefined,
        addBreakpoint: async () => undefined,
        removeBreakpoint: async () => undefined,
        getVariables: async () => ({ scopes: [] }),
        evaluateExpression: async () => ({ result: 'ok' }),
        getBreakpoints: () => [],
        clearAllBreakpoints: () => undefined,
        getActiveSession: () => undefined,
    };
}

/**
 * Test suite for DebuggingHandler state change detection
 */
suite('DebuggingHandler State Change Detection', () => {
    
    test('hasStateChanged should detect line number changes', () => {
        const handler = new DebuggingHandler({} as any, {} as any, 30);
        
        const beforeState = new DebugState();
        beforeState.sessionActive = true;
        beforeState.updateLocation('/test/file.js', 'file.js', 10, 'let x = 5;', []);
        beforeState.updateContext(1, 1);
        beforeState.updateFrameName('main');
        
        const afterState = beforeState.clone();
        afterState.updateLocation('/test/file.js', 'file.js', 11, 'let y = 10;', []);
        
        // Use reflection to access the private method for testing
        const hasStateChanged = (handler as any).hasStateChanged(beforeState, afterState);
        
        assert.strictEqual(hasStateChanged, true);
    });
    
    test('hasStateChanged should detect file changes', () => {
        const handler = new DebuggingHandler({} as any, {} as any, 30);
        
        const beforeState = new DebugState();
        beforeState.sessionActive = true;
        beforeState.updateLocation('/test/file1.js', 'file1.js', 10, 'let x = 5;', []);
        beforeState.updateContext(1, 1);
        
        const afterState = beforeState.clone();
        afterState.updateLocation('/test/file2.js', 'file2.js', 10, 'let x = 5;', []);
        
        const hasStateChanged = (handler as any).hasStateChanged(beforeState, afterState);
        
        assert.strictEqual(hasStateChanged, true);
    });
    
    test('hasStateChanged should detect session status changes', () => {
        const handler = new DebuggingHandler({} as any, {} as any, 30);
        
        const beforeState = new DebugState();
        beforeState.sessionActive = true;
        beforeState.updateLocation('/test/file.js', 'file.js', 10, 'let x = 5;', []);
        
        const afterState = beforeState.clone();
        afterState.sessionActive = false;
        
        const hasStateChanged = (handler as any).hasStateChanged(beforeState, afterState);
        
        assert.strictEqual(hasStateChanged, true);
    });
    
    test('hasStateChanged should detect frame name changes', () => {
        const handler = new DebuggingHandler({} as any, {} as any, 30);
        
        const beforeState = new DebugState();
        beforeState.sessionActive = true;
        beforeState.updateLocation('/test/file.js', 'file.js', 10, 'let x = 5;', []);
        beforeState.updateFrameName('main');
        
        const afterState = beforeState.clone();
        afterState.updateFrameName('helper');
        
        const hasStateChanged = (handler as any).hasStateChanged(beforeState, afterState);
        
        assert.strictEqual(hasStateChanged, true);
    });
    
    test('hasStateChanged should return false for identical states', () => {
        const handler = new DebuggingHandler({} as any, {} as any, 30);
        
        const beforeState = new DebugState();
        beforeState.sessionActive = true;
        beforeState.updateLocation('/test/file.js', 'file.js', 10, 'let x = 5;', []);
        beforeState.updateContext(1, 1);
        beforeState.updateFrameName('main');
        
        const afterState = beforeState.clone();
        
        const hasStateChanged = (handler as any).hasStateChanged(beforeState, afterState);
        
        assert.strictEqual(hasStateChanged, false);
    });
    
    test('hasStateChanged should handle states without location info', () => {
        const handler = new DebuggingHandler({} as any, {} as any, 30);
        
        const beforeState = new DebugState();
        beforeState.sessionActive = true;
        // No location info
        
        const afterState = new DebugState();
        afterState.sessionActive = true;
        afterState.updateLocation('/test/file.js', 'file.js', 10, 'let x = 5;', []);
        
        const hasStateChanged = (handler as any).hasStateChanged(beforeState, afterState);
        
        assert.strictEqual(hasStateChanged, true);
    });

    test('DebugState should report running execution state when session is active without pause context', () => {
        const state = createRunningState();

        assert.strictEqual(state.getExecutionState(), 'running');
        assert.strictEqual(state.toJSON().executionState, 'running');
    });

    test('DebugState should report paused execution state when pause context exists', () => {
        const state = createPausedState();

        assert.strictEqual(state.getExecutionState(), 'paused');
        assert.strictEqual(state.toJSON().executionState, 'paused');
    });

    test('handleContinue should return running status when execution resumes and keeps running', async () => {
        const handler = new DebuggingHandler(createMockExecutor({
            states: [createPausedState(), createRunningState(), createRunningState()],
            stopCounts: [0, 0, 0],
            continuedCounts: [0, 1, 1],
        }) as any, {} as any, 30);

        const resultText = await handler.handleContinue();
        const result = JSON.parse(resultText);

        assert.strictEqual(result.status, 'running');
        assert.strictEqual(result.state.executionState, 'running');
        assert.match(result.message, /No breakpoint hit/i);
    });

    test('handleContinue should return paused status when debugger stops again immediately', async () => {
        const handler = new DebuggingHandler(createMockExecutor({
            states: [createPausedState(), createPausedState(10), createPausedState(10)],
            stopCounts: [0, 1, 1],
            continuedCounts: [0, 1, 1],
        }) as any, {} as any, 30);

        const resultText = await handler.handleContinue();
        const result = JSON.parse(resultText);

        assert.strictEqual(result.status, 'paused');
        assert.strictEqual(result.state.executionState, 'paused');
        assert.match(result.message, /paused again|different location/i);
    });
});
