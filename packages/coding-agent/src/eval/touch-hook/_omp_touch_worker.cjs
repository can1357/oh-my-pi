"use strict";
// The writing thread waits for a one-byte FilteredTouch ACK: 0 refused, 1 handled, 3 skip parent.
// The shared word also uses -1 until the frame is written, -2 while awaiting its ACK, and 2 for a
// local transport failure.
const net = require("node:net");
const { parentPort, workerData } = require("node:worker_threads");

const { sock, sab } = workerData;
const ack = new Int32Array(sab);
let conn;
let pending = false;
// Counts requests, so a late write callback never marks a later request's frame written.
let requests = 0;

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
		if (pending && data.length === 1 && (data[0] === 0 || data[0] === 1 || data[0] === 3)) settle(data[0]);
		else fail(socket);
	});
	socket.on("error", () => fail(socket));
	socket.on("close", () => fail(socket));
	return socket;
}

parentPort.on("message", frame => {
	pending = true;
	const request = ++requests;
	try {
		(conn ?? connect()).write(frame, error => {
			if (error || !pending || request !== requests) return;
			// Only from -1: the ACK may already have landed.
			if (Atomics.compareExchange(ack, 0, -1, -2) === -1) Atomics.notify(ack, 0);
		});
	} catch {
		fail(conn);
	}
});
