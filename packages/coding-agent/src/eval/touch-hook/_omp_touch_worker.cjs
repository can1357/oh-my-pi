"use strict";
// The writing thread waits while this client sends a binary Touch frame and receives one byte (0 or 1).
// The shared word is -1 while waiting, 0 for refusal, 1 for acceptance, and 2 for transport failure.
const net = require("node:net");
const { parentPort, workerData } = require("node:worker_threads");

const { sock, sab } = workerData;
const ack = new Int32Array(sab);
let conn;
let pending = false;

function settle(state) {
	if (!pending) return;
	pending = false;
	Atomics.store(ack, 0, state);
	Atomics.notify(ack, 0);
}

function fail(socket) {
	if (conn !== socket) return;
	conn = undefined;
	socket?.destroy();
	settle(2);
}

function connect() {
	const socket = net.connect(sock);
	conn = socket;
	socket.on("data", data => {
		if (conn !== socket) return;
		if (pending && data.length === 1 && (data[0] === 0 || data[0] === 1)) settle(data[0]);
		else fail(socket);
	});
	socket.on("error", () => fail(socket));
	socket.on("close", () => fail(socket));
	return socket;
}

parentPort.on("message", frame => {
	pending = true;
	try {
		(conn ?? connect()).write(frame);
	} catch {
		fail(conn);
	}
});
