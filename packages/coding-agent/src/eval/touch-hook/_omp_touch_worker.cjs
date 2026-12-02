"use strict";
// The touch channel client `_omp_touch.cjs` starts in a worker thread: the writing thread blocks in
// `Atomics.wait` while this one sends `<abs_path>\0` over a persistent connection and waits for the
// host's 1-byte ACK. The channel is a Unix socket (POSIX) or a named pipe `\\.\pipe\…` (Windows);
// Node's and Bun's `net.connect(path)` open either. Shared buffer layout: `ctrl` = Int32Array[4]
// (state: 0 idle, 1 pending, 2 ack, 3 failed; channel path byte length; frame byte length incl. NUL),
// then the channel path bytes and the frame bytes. Every request leaves state 1 (ack, error or close)
// and notifies.
const net = require("node:net");
const { parentPort, workerData } = require("node:worker_threads");

const sab = workerData.sab;
const ctrl = new Int32Array(sab, 0, 4);
const data = new Uint8Array(sab, 16);

let conn = null;
let currentSock;
let connected = false;
let queued = null;
let pending = false;

function settle(state) {
	if (!pending) return;
	pending = false;
	Atomics.store(ctrl, 0, state);
	Atomics.notify(ctrl, 0);
}

function connect(sockPath) {
	if (conn) conn.destroy();
	currentSock = sockPath;
	connected = false;
	const socket = net.connect(sockPath);
	conn = socket;
	socket.on("connect", () => {
		if (conn !== socket) return;
		connected = true;
		if (queued) {
			socket.write(queued);
			queued = null;
		}
	});
	socket.on("data", () => {
		if (conn === socket) settle(2);
	});
	const fail = () => {
		if (conn !== socket) return;
		conn = null;
		connected = false;
		queued = null;
		settle(3);
	};
	socket.on("error", fail);
	socket.on("close", fail);
}

parentPort.on("message", () => {
	try {
		const sockLen = ctrl[1];
		const sockPath = Buffer.from(data.subarray(0, sockLen)).toString("utf8");
		const frame = Buffer.from(data.subarray(sockLen, sockLen + ctrl[2]));
		pending = true;
		if (sockPath !== currentSock || !conn || conn.destroyed) connect(sockPath);
		if (connected) conn.write(frame);
		else queued = frame;
	} catch {
		settle(3);
	}
});
