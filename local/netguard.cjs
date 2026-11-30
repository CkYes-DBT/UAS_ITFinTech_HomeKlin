// Offline proof for Node (python run.py --deny-network): every connection to an address that is not on
// this machine is refused and written to HOMEKLIN_NETGUARD_LOG. Loaded with NODE_OPTIONS=--require, so it
// covers the gateway, the payment simulator, Next.js and its workers, and the seed. Only loopback
// (127.0.0.0/8, ::1, localhost) and pipes are allowed; a private LAN address is refused too.
"use strict";
const net = require("node:net");
const dns = require("node:dns");
const dgram = require("node:dgram");
const fs = require("node:fs");

const logFile = process.env.HOMEKLIN_NETGUARD_LOG;
const isLocal = (host) => {
  if (host === undefined || host === null || host === "") return true; // connect() with no host means localhost
  const value = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || value === "::" || value === "0.0.0.0" || /^127\.\d+\.\d+\.\d+$/.test(value) || value === "::ffff:127.0.0.1";
};

function refuse(kind, host, port) {
  const line = `${new Date().toISOString()} pid=${process.pid} ${kind} ${host}:${port ?? ""}\n`;
  try {
    if (logFile) fs.appendFileSync(logFile, line);
  } catch {}
  return Object.assign(new Error(`netguard: ${kind} to ${host} refused (this run may not leave the machine)`), { code: "ENETUNREACH" });
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patchedConnect(...args) {
  const first = args[0];
  let host;
  let port;
  if (first && typeof first === "object" && !Array.isArray(first)) {
    if (first.path) return connect.apply(this, args); // a pipe or unix socket
    host = first.host;
    port = first.port;
  } else if (typeof first === "string" && !/^\d+$/.test(first)) {
    return connect.apply(this, args); // a pipe path
  } else {
    port = first;
    host = typeof args[1] === "string" ? args[1] : undefined;
  }
  if (isLocal(host)) return connect.apply(this, args);
  const error = refuse("connect", host, port);
  process.nextTick(() => this.destroy(error));
  return this;
};

const lookup = dns.lookup;
dns.lookup = function patchedLookup(hostname, ...rest) {
  if (isLocal(hostname) || net.isIP(hostname)) return lookup.call(this, hostname, ...rest);
  const callback = rest.find((entry) => typeof entry === "function");
  const error = Object.assign(refuse("dns", hostname), { code: "ENOTFOUND" });
  if (callback) process.nextTick(callback, error);
  return {};
};
for (const name of ["resolve", "resolve4", "resolve6", "resolveAny"]) {
  const original = dns[name];
  if (typeof original === "function") {
    dns[name] = function (hostname, ...rest) {
      if (isLocal(hostname)) return original.call(this, hostname, ...rest);
      const callback = rest.find((entry) => typeof entry === "function");
      if (callback) process.nextTick(callback, Object.assign(refuse("dns", hostname), { code: "ENOTFOUND" }));
      return {};
    };
  }
}
const lookupPromise = dns.promises.lookup;
dns.promises.lookup = async function (hostname, ...rest) {
  if (isLocal(hostname) || net.isIP(hostname)) return lookupPromise.call(this, hostname, ...rest);
  throw Object.assign(refuse("dns", hostname), { code: "ENOTFOUND" });
};

const send = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function patchedSend(...args) {
  const strings = args.filter((entry) => typeof entry === "string");
  const host = strings.length ? strings[strings.length - 1] : undefined;
  if (host === undefined || isLocal(host)) return send.apply(this, args);
  throw refuse("udp", host);
};
