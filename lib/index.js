// =============================================================================
//                                    _
//  |_ _|_ _|_ ._ __ _  ._ _.  _  _ _|_    | __ _ |_     _|_  _|  _       ._
//  | | |_  |_ |_)  (_| | (_| (_ (/_ | |_| |   _> | | |_| |_ (_| (_) \/\/ | |
//             |     _|
// -----------------------------------------------------------------------------
// gracefully shuts downs http server
// can be used with http, express, koa, ...
// (c) 2026 Sebastian Hildebrandt
// License: MIT
// =============================================================================

const debug = require('debug')('http-graceful-shutdown');
const os = require('node:os');

// shared by all servers in this process: only the last one to finish may exit
let running = 0;
let exitWhenDone = false;
let exitCode = 0;

/**
 * Gracefully shuts down `server` when the process receives
 * the passed signals
 *
 * @param {http.Server} server
 * @param {object} opts
 *        signals: string (each signal separated by SPACE)
 *        timeout: max. time in ms for open connections, preShutdown and onShutdown (each)
 *        forceExit: force process.exit() - otherwise just let event loop clear
 *        development: boolean value (if true, no graceful shutdown to speed up development
 *        preShutdown: optional function. Needs to return a promise. - HTTP sockets are still available and untouched
 *        onShutdown: optional function. Needs to return a promise.
 *        finally: optional function, handled at the end of the shutdown.
 */

function GracefulShutdown(server, opts) {
	// option handling
	// ----------------------------------
	opts = opts || {};

	// merge opts with default options (undefined values keep the default)
	const options = {
		signals: 'SIGINT SIGTERM',
		timeout: 30000,
		development: false,
		forceExit: true,
		onShutdown: (signal) => Promise.resolve(signal),
		preShutdown: (signal) => Promise.resolve(signal),
	};
	Object.keys(opts).forEach((key) => {
		if (opts[key] !== undefined) {
			options[key] = opts[key];
		}
	});

	let isShuttingDown = false;
	const sockets = new Set();
	const sessions = new Set();
	let finalRun = false;
	let shutdownPromise = null;

	const signals = options.signals
		.split(' ')
		.map((s) => s.trim())
		.filter((s) => !!s.length);

	signals.forEach((signal) => {
		if (signal === 'SIGKILL' || signal === 'SIGSTOP') {
			throw new Error(`http-graceful-shutdown: signal ${signal} cannot be intercepted`);
		}
		if (!(signal in os.constants.signals)) {
			process.emitWarning(`http-graceful-shutdown: unknown signal ${signal}`);
		}
	});

	let firstSignalAt = 0;

	function onSignal(signal) {
		// first signal joins a running manual shutdown; after a failed preShutdown a later signal retries
		if (firstSignalAt && shutdownPromise) {
			// npm/nodemon forward SIGINT, so one Ctrl-C can arrive twice in quick succession
			if (options.forceExit && Date.now() - firstSignalAt >= 1000) {
				debug('received repeated shut down signal, forcing shutdown');
				process.exit(1);
			}
			return;
		}
		firstSignalAt = Date.now();
		debug('received shut down signal', signal);
		running++;
		exitWhenDone = exitWhenDone || options.forceExit;
		shutdown(signal)
			.catch((err) => {
				debug('server shut down error occurred', err);
				process.exitCode = exitCode = 1;
			})
			.then(() => {
				if (--running === 0 && exitWhenDone) {
					process.exit(exitCode);
				}
			});
	}

	signals.forEach((signal) => process.on(signal, onSignal));

	// helper function
	// ----------------------------------
	function destroy(socket, force = false) {
		if ((!socket._openRequests && isShuttingDown) || force) {
			socket.destroy();
			sockets.delete(socket);
		}
	}

	function destroyAllConnections(force = false) {
		// destroy empty and idle connections / all connections (if force = true)
		debug(`Destroy Connections : ${force ? 'forced close' : 'close'}`);
		const openBefore = sockets.size;
		sockets.forEach((socket) => {
			const serverResponse = socket._httpMessage;

			// send connection close header to open connections
			if (serverResponse && !force) {
				if (!serverResponse.headersSent) {
					serverResponse.setHeader('connection', 'close');
				}
			} else {
				destroy(socket, force);
			}
		});

		debug(`Connections destroyed : ${openBefore - sockets.size}`);
		debug(`Connections open      : ${sockets.size}`);
	}

	function track(socket) {
		if (isShuttingDown) {
			socket.destroy();
			return;
		}
		sockets.add(socket);
		socket.once('close', () => {
			sockets.delete(socket);
		});
	}

	// set up server/process events
	// ----------------------------------
	server.on('request', (req, res) => {
		const socket = req.socket;
		socket._openRequests = (socket._openRequests || 0) + 1;
		if (isShuttingDown && !res.headersSent) {
			res.setHeader('connection', 'close');
		}

		res.on('finish', () => {
			socket._openRequests--;
			destroy(socket);
		});
	});

	server.on('connection', track);

	// http2
	server.on('session', (session) => {
		sessions.add(session);
		session.once('close', () => sessions.delete(session));
	});

	server.on('secureConnection', (socket) => {
		// TLS: the request state lives on the TLS socket, so track it instead of the raw one
		if (socket._parent) {
			sockets.delete(socket._parent);
		}
		track(socket);
	});

	// shutdown event (per signal)
	// ----------------------------------
	function shutdown(sig) {
		function cleanupHttp() {
			destroyAllConnections();
			sessions.forEach((session) => session.close());
			debug('Close http server');

			return new Promise((resolve, reject) => {
				server.close((err) => {
					if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
						return reject(err);
					}
					return resolve(true);
				});
			});
		}

		debug(`shutdown signal - ${sig}`);

		// Don't bother with graceful shutdown on development to speed up round trip
		if (options.development) {
			debug('DEV-Mode - immediate forceful shutdown');
			return process.exit(0);
		}

		function finalHandler() {
			if (!finalRun) {
				finalRun = true;
				if (typeof options.finally === 'function') {
					debug('executing finally()');
					return Promise.resolve().then(() => options.finally(sig));
				}
			}

			return Promise.resolve();
		}

		// resolves to true if `ms` passed before `promise` settled
		function timedOut(promise, ms) {
			let timer;
			const timeout = new Promise((resolve) => {
				timer = setTimeout(() => resolve(true), Math.min(Math.max(0, ms), 2 ** 31 - 1));
			});
			return Promise.race([promise.then(() => false, () => false), timeout])
				.finally(() => clearTimeout(timer));
		}

		// runs a user hook, rejects if it takes longer than `timeout` (0 = no limit)
		function runHook(name) {
			const result = Promise.resolve().then(() => options[name](sig));
			if (!(options.timeout > 0)) {
				return result;
			}
			return timedOut(result, options.timeout).then((late) =>
				late ? Promise.reject(new Error(`${name} timed out after ${options.timeout}ms`)) : result);
		}

		function closeServer() {
			isShuttingDown = true;

			// server.close() calls back once every connection is gone, tracked or not
			const serverClosed = cleanupHttp();

			return timedOut(serverClosed, options.timeout)
				.then((force) => {
					if (!force) {
						debug('All connections closed. Continue to shutting down');
						return serverClosed;
					}
					debug(`Could not close connections in time (${options.timeout}ms), will forcefully shut down`);
					destroyAllConnections(force);
					if (typeof server.closeAllConnections === 'function') {
						server.closeAllConnections();
					}
					return timedOut(serverClosed, 1000).then((stillOpen) => {
						if (stillOpen) {
							debug('server did not close in time, continuing shutdown');
						}
					});
				})
				.then(() => runHook('onShutdown'))
				.then(finalHandler)
				.catch((err) => {
					debug(err instanceof Error ? err.stack : String(err));
					return finalHandler()
						.catch((finalErr) => {
							debug('finally() failed', finalErr);
						})
						.then(() => {
							throw err;
						});
				});
		}

		if (shutdownPromise) {
			return shutdownPromise;
		}

		debug('shutting down');

		shutdownPromise = runHook('preShutdown').then(closeServer, (err) => {
			debug('preShutdown failed', err);
			if (exitWhenDone && firstSignalAt) {
				return closeServer().then(() => {
					throw err;
				});
			}
			// nothing was shut down yet, allow a retry
			shutdownPromise = null;
			throw err;
		});

		// without forceExit a repeated signal is a no-op, so drop the listeners and the server reference
		const cleanupListeners = () => {
			if (!options.forceExit && shutdownPromise) {
				signals.forEach((signal) => process.off(signal, onSignal));
			}
		};
		shutdownPromise.then(cleanupListeners, cleanupListeners);

		return shutdownPromise;
	}

	function shutdownManual() {
		return shutdown('manual');
	}

	return shutdownManual;
}

module.exports = GracefulShutdown;
