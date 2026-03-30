// Copyright (c) Microsoft Corporation.

import { execSync } from 'child_process';
import { logger } from './logger';

/**
 * Information about a running process
 */
export interface ProcessInfo {
	pid: number;
	name: string;
	commandLine: string;
}

/**
 * Resolve a process name to a single PID.
 *
 * Performs a case-insensitive substring match against process names.
 * - If exactly one process matches, returns its info.
 * - If zero match, throws with a "not found" message.
 * - If multiple match, throws with the full list so the agent can refine.
 */
export function resolveProcessByName(processName: string): ProcessInfo {
	const matches = listMatchingProcesses(processName);

	if (matches.length === 0) {
		throw new Error(`No process found matching "${processName}".`);
	}

	if (matches.length > 1) {
		const list = matches
			.map(p => `  PID ${p.pid}: ${p.commandLine}`)
			.join('\n');
		throw new Error(
			`Multiple processes match "${processName}" (${matches.length} found). ` +
			`Please provide a more specific process name or use configurationName with a launch.json ` +
			`that has the exact processId.\n${list}`
		);
	}

	logger.info(`Resolved process "${processName}" to PID ${matches[0].pid}`);
	return matches[0];
}

/**
 * List all running processes whose name contains the given string (case-insensitive).
 * Cross-platform: uses `ps` on Unix/macOS and `wmic` on Windows.
 */
function listMatchingProcesses(processName: string): ProcessInfo[] {
	const isWindows = process.platform === 'win32';
	const needle = processName.toLowerCase();

	try {
		if (isWindows) {
			return listProcessesWindows(needle);
		} else {
			return listProcessesUnix(needle);
		}
	} catch (error) {
		logger.error('Failed to list processes', error);
		throw new Error(`Failed to enumerate processes: ${error}`);
	}
}

/**
 * Unix/macOS: parse `ps -eo pid,comm,args`
 */
function listProcessesUnix(needle: string): ProcessInfo[] {
	const output = execSync('ps -eo pid,comm,args', { encoding: 'utf8', timeout: 5000 });
	const lines = output.split('\n').slice(1); // skip header
	const results: ProcessInfo[] = [];

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}

		// Format: "  PID COMMAND          ARGS..."
		const match = trimmed.match(/^\s*(\d+)\s+(\S+)\s+(.*)/);
		if (!match) {
			continue;
		}

		const pid = parseInt(match[1], 10);
		const name = match[2];
		const commandLine = match[3] || name;

		if (name.toLowerCase().includes(needle) || commandLine.toLowerCase().includes(needle)) {
			// Skip our own process
			if (pid === process.pid) {
				continue;
			}
			results.push({ pid, name, commandLine });
		}
	}

	return results;
}

/**
 * Windows: parse `wmic process get ProcessId,Name,CommandLine /format:csv`
 */
function listProcessesWindows(needle: string): ProcessInfo[] {
	const output = execSync(
		'wmic process get ProcessId,Name,CommandLine /format:csv',
		{ encoding: 'utf8', timeout: 10000 }
	);
	const lines = output.split('\n').slice(1); // skip header
	const results: ProcessInfo[] = [];

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}

		// CSV format: Node,CommandLine,Name,ProcessId
		const parts = trimmed.split(',');
		if (parts.length < 4) {
			continue;
		}

		const commandLine = parts[1] || '';
		const name = parts[2] || '';
		const pid = parseInt(parts[3], 10);

		if (isNaN(pid)) {
			continue;
		}

		if (name.toLowerCase().includes(needle) || commandLine.toLowerCase().includes(needle)) {
			if (pid === process.pid) {
				continue;
			}
			results.push({ pid, name, commandLine });
		}
	}

	return results;
}
