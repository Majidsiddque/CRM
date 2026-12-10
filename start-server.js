/* global console, process */
// Temporary wrapper to catch startup errors
try {
  console.log('Starting server...');
  console.log('Node version:', process.version);
  console.log('Platform:', process.platform);
  console.log('Loading index...');
  await import('./dist/index.js');
} catch (error) {
  console.error('❌ Server startup failed!');
  console.error('Error:', error.message);
  console.error('Stack:', error.stack);
  process.exit(1);
}
