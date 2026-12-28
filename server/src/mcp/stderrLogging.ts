// Imported first by stdio.ts: stdout carries the MCP protocol there, so a stray console.log would corrupt it.
console.log = console.error;
console.info = console.error;
