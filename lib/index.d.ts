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
    preShutdown?: (signal?: string) => void | Promise<void>;
    onShutdown?: (signal?: string) => void | Promise<void>;
    finally?: (signal?: string) => void | Promise<void>;
  }
}

export = GracefulShutdown;
