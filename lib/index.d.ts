// Type definitions for http-graceful-shutdown
// Project: https://github.com/sebhildebrandt/http-graceful-shutdown
// Definitions by: sebhildebrandt <https://github.com/sebhildebrandt>

/// <reference types="node" />

import { Server } from 'net';

declare function GracefulShutdown(
  server: Server,
  options?: GracefulShutdown.Options
): () => Promise<void>

declare namespace GracefulShutdown {
  interface Options {
    signals?: string;
    timeout?: number;
    development?: boolean;
    forceExit?: boolean;
    preShutdown?: (signal?: string) => unknown;
    onShutdown?: (signal?: string) => unknown;
    finally?: (signal?: string) => unknown;
  }
}

export = GracefulShutdown;
