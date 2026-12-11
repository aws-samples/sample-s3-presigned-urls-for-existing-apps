// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Entry point. Reads configuration, then listens on HOST:PORT (loopback by default).
 */

import { createApp } from './app';
import { ConfigurationError, loadConfig } from './lib/config';

function main(): void {
  try {
    const config = loadConfig();
    createApp(config).listen(config.port, config.host, () => {
      console.debug(`Listening on http://${config.host}:${config.port} with the ${config.storageBackend} backend`);
    });
  } catch (err) {
    if (err instanceof ConfigurationError) {
      console.error(`Configuration error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

main();
