// Startup stays closed until a reviewed deployment wires a real identity and a verified account store.
console.error('Hosted mode is disabled. See OPERATIONS.md for the release gates.');
process.exitCode = 1;
