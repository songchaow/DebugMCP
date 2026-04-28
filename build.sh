#!/bin/bash
set -e

echo "=== Compiling TypeScript ==="
npm run compile

echo "=== Packaging VSIX ==="
npx @vscode/vsce package --target win32-x64 -o out/debugmcp-win32-x64.vsix
npx @vscode/vsce package --target linux-x64 -o out/debugmcp-linux-x64.vsix
npx @vscode/vsce package --target darwin-arm64 -o out/debugmcp-darwin-arm64.vsix

echo "=== Done ==="
ls -lh out/*.vsix
