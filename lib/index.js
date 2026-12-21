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

/**
 * Gracefully shuts down `server` when the process receives
 * the passed signals
 *
 * @param {http.Server} server
 * @param {object} opts
 *        signals: string (each signal separated by SPACE)
 *        timeout: timeout value for forceful shutdown in ms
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
	let finalRun = false;
	let shutdownPromise = null;

	function onceFactory() {
		let firstCallAt = 0;
		return (emitter, events, callback) => {
			function call() {
				// first signal joins a running manual shutdown; after a failed preShutdown a later signal retries
				if (!firstCallAt || !shutdownPromise) {
					firstCallAt = Date.now();
					return callback.apply(this, arguments);
				}
				// npm/nodemon forward SIGINT, so one Ctrl-C can arrive twice in quick succession
				if (options.forceExit && Date.now() - firstCallAt >= 1000) {
					debug('received repeated shut down signal, forcing shutdown');
					process.exit(1);
				}
			}
			events.forEach((e) => emitter.on(e, call));
			return () => events.forEach((e) => emitter.off(e, call));
		};
	}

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

	const once = onceFactory();

	const removeSignalListeners = once(process, signals, (signal) => {
		debug('received shut down signal', signal);
		shutdown(signal)
			.then(() => {
				if (options.forceExit) {
					process.exit(0);
				}
			})
			.catch((err) => {
				debug('server shut down error occurred', err);
				if (options.forceExit) {
					process.exit(1);
				}
				process.exitCode = 1;
			});
	});

	// helper function
	// ----------------------------------
	function isFunction(functionToCheck) {
		const getType = Object.prototype.toString.call(functionToCheck);
		return /^\[object\s([a-zA-Z]+)?Function\]$/.test(getType);
	}

	function destroy(socket, force = false) {
		if ((socket._isIdle && isShuttingDown) || force) {
			socket.destroy();
			sockets.delete(socket);
		}
	}

	function destroyAllConnections(force = false) {
		// destroy empty and idle connections / all connections (if force = true)
		debug(`Destroy Connections : ${force ? 'forced close' : 'close'}`);
		let counter = 0;
		sockets.forEach((socket) => {
			const serverResponse = socket._httpMessage;

			// send connection close header to open connections
			if (serverResponse && !force) {
				if (!serverResponse.headersSent) {
					serverResponse.setHeader('connection', 'close');
				}
			} else {
				counter++;
				destroy(socket, force);
			}
		});

		debug(`Connections destroyed : ${counter}`);
		debug(`Connections open      : ${sockets.size}`);
	}

	function track(socket) {
		if (isShuttingDown) {
			socket.destroy();
			return;
		}
		socket._isIdle = true;
		sockets.add(socket);
		socket.once('close', () => {
			sockets.delete(socket);
		});
	}

	// set up server/process events
	// ----------------------------------
	server.on('request', (req, res) => {
		const socket = req.socket;
		socket._isIdle = false;
		if (isShuttingDown && !res.headersSent) {
			res.setHeader('connection', 'close');
		}

		res.on('finish', () => {
			socket._isIdle = true;
			destroy(socket);
		});
	});

	server.on('connection', track);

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
			debug('Close http server');

			return new Promise((resolve, reject) => {
				server.close((err) => {
					if (err) {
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
				if (options.finally && isFunction(options.finally)) {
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
				timer = setTimeout(() => resolve(true), ms);
			});
			return Promise.race([promise.then(() => false, () => false), timeout])
				.finally(() => clearTimeout(timer));
		}

		// runs a user hook, rejects if it takes longer than `timeout`
		function runHook(name) {
			const result = Promise.resolve().then(() => options[name](sig));
			return timedOut(result, Math.max(0, options.timeout)).then((late) =>
				late ? Promise.reject(new Error(`${name} timed out after ${options.timeout}ms`)) : result);
		}

		if (shutdownPromise) {
			return shutdownPromise;
		}

		debug('shutting down');

		shutdownPromise = runHook('preShutdown')
			.then(
				() => {
					isShuttingDown = true;

					// server.close() calls back once every connection is gone, tracked or not
					const serverClosed = cleanupHttp();

					return timedOut(serverClosed, Math.max(0, options.timeout))
						.then((force) => {
							if (!force) {
								debug('All connections closed. Continue to shutting down');
								return serverClosed;
							}
							debug(`Could not close connections in time (${options.timeout}ms), will forcefully shut down`);
							destroyAllConnections(force);
							if (isFunction(server.closeAllConnections)) {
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
				},
				(err) => {
					// nothing was shut down yet, allow a retry
					debug('preShutdown failed', err);
					shutdownPromise = null;
					throw err;
				},
			);

		// without forceExit a repeated signal is a no-op, so drop the listeners and the server reference
		const cleanupListeners = () => {
			if (!options.forceExit && shutdownPromise) {
				removeSignalListeners();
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
