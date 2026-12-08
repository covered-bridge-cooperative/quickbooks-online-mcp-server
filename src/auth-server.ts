#!/usr/bin/env node
/**
 * QuickBooks OAuth Authentication Server
 *
 * Fix for Issue #6: This script was missing, causing `npm run auth` to fail.
 *
 * Usage: npm run auth
 *
 * This script initiates the OAuth 2.0 flow to obtain QuickBooks API tokens.
 * It will:
 * 1. Start a local server on port 8000 (loopback only by default)
 * 2. Open your browser to the QuickBooks authorization page
 * 3. Handle the callback and save tokens to .env
 * 4. Close automatically when complete (or after a timeout)
 *
 * This is the ONLY entry point allowed to start the interactive browser login
 * in production: a host-spawned MCP server fails fast with an actionable
 * error instead, because nobody is there to complete a browser login.
 *
 * Prerequisites:
 * - QUICKBOOKS_CLIENT_ID and QUICKBOOKS_CLIENT_SECRET must be set in .env
 * - The redirect URI registered in your Intuit app must match
 *   QUICKBOOKS_REDIRECT_URI exactly. Sandbox: http://localhost:8000/callback.
 *   Production: a public HTTPS URL that forwards to this local port (Intuit
 *   rejects localhost and IP hosts for production apps).
 */

import { quickbooksClient } from './clients/quickbooks-client.js';

async function main() {
  console.log('QuickBooks OAuth Authentication');
  console.log('================================\n');
  console.log('Starting OAuth flow...');
  console.log('A browser window will open for you to authorize the application.\n');

  try {
    // A human is present: allow the interactive login (required in production).
    quickbooksClient.enableInteractiveAuth();

    // The authenticate method will trigger the OAuth flow if no tokens exist
    await quickbooksClient.authenticate();

    console.log('\n✓ Successfully authenticated with QuickBooks!');
    console.log('Tokens have been saved to your .env file.');
    console.log('\nYou can now use the MCP server.');

    process.exit(0);
  } catch (error) {
    const production = (process.env.QUICKBOOKS_ENVIRONMENT || 'sandbox') === 'production';
    console.error('\n✗ Authentication failed:', error instanceof Error ? error.message : error);
    console.error('\nPlease check:');
    console.error('1. QUICKBOOKS_CLIENT_ID and QUICKBOOKS_CLIENT_SECRET are set in .env and match this environment');
    if (production) {
      console.error('2. QUICKBOOKS_REDIRECT_URI is the public HTTPS URL registered on the Production "Redirect URIs" tab');
      console.error('3. That URL reaches this machine (tunnel to 127.0.0.1:8000), or you rewrote the browser address');
      console.error('   to http://localhost:8000/callback?code=...&state=... by hand (see "Production Setup" in the README)');
    } else {
      console.error('2. QUICKBOOKS_REDIRECT_URI (default http://localhost:8000/callback) is registered as a sandbox redirect URI');
    }

    process.exit(1);
  }
}

main();
