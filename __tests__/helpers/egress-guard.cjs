/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Preload guard (`NODE_OPTIONS="--require .../egress-guard.cjs"`) that fails
 * the process immediately if any code attempts:
 *   1. A TCP socket connection to a non-loopback host (anything other than
 *      `localhost`, `127.0.0.1`, `::1`, `[::1]`, or a local Unix socket path).
 *   2. A DNS lookup or resolution for Google Cloud / ADC / GCE metadata hosts
 *      (`*.googleapis.com`, `metadata.google.internal`, `169.254.169.254`).
 */

'use strict';

const net = require('net');
const dns = require('dns');
const fs = require('fs');

function recordViolation(kind, target) {
  const logPath = process.env.SPANNERCG_EGRESS_LOG;
  if (logPath) {
    try {
      fs.appendFileSync(
        logPath,
        JSON.stringify({
          kind,
          target,
          pid: process.pid,
          stack: new Error().stack,
        }) + '\n',
        'utf-8'
      );
    } catch {
      /* ignore logging error */
    }
  }
}

function isLoopbackHost(host) {
  if (!host) return true; // default host in net.connect({ port }) is localhost
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h === '0:0:0:0:0:0:0:1' ||
    h === '::ffff:127.0.0.1' ||
    h.startsWith('127.') ||
    h.startsWith('::ffff:127.')
  );
}

function isForbiddenDnsHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return (
    h.endsWith('.googleapis.com') ||
    h === 'googleapis.com' ||
    h.endsWith('.google.com') ||
    h === 'metadata.google.internal' ||
    h === 'metadata' ||
    h === '169.254.169.254'
  );
}

const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = args[0];
  if (typeof first === 'object' && first !== null && !Array.isArray(first)) {
    // Ignore Unix domain sockets / IPC pipes (`{ path: ... }`)
    if (!first.path && !isLoopbackHost(first.host)) {
      const target = `${first.host}:${first.port}`;
      recordViolation('tcp.connect', target);
      throw new Error(
        `[EGRESS_GUARD] Forbidden non-loopback TCP connect to ${target} in a test`
      );
    }
  } else if (typeof first === 'number') {
    const maybeHost = typeof args[1] === 'string' ? args[1] : 'localhost';
    if (!isLoopbackHost(maybeHost)) {
      const target = `${maybeHost}:${first}`;
      recordViolation('tcp.connect', target);
      throw new Error(
        `[EGRESS_GUARD] Forbidden non-loopback TCP connect to ${target} in a test`
      );
    }
  }
  return origConnect.apply(this, args);
};

const origLookup = dns.lookup;
dns.lookup = function (hostname, ...rest) {
  if (isForbiddenDnsHost(hostname)) {
    recordViolation('dns.lookup', String(hostname));
    throw new Error(`[EGRESS_GUARD] Forbidden DNS lookup for "${hostname}" in a test`);
  }
  return origLookup.call(this, hostname, ...rest);
};

for (const fn of ['resolve', 'resolve4', 'resolve6', 'resolveAny']) {
  if (typeof dns[fn] === 'function') {
    const orig = dns[fn];
    dns[fn] = function (hostname, ...rest) {
      if (isForbiddenDnsHost(hostname)) {
        recordViolation(`dns.${fn}`, String(hostname));
        throw new Error(`[EGRESS_GUARD] Forbidden dns.${fn} for "${hostname}" in a test`);
      }
      return orig.call(this, hostname, ...rest);
    };
  }
}

if (dns.promises) {
  for (const fn of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny']) {
    if (typeof dns.promises[fn] === 'function') {
      const orig = dns.promises[fn].bind(dns.promises);
      dns.promises[fn] = async function (hostname, ...rest) {
        if (isForbiddenDnsHost(hostname)) {
          recordViolation(`dns.promises.${fn}`, String(hostname));
          throw new Error(`[EGRESS_GUARD] Forbidden dns.promises.${fn} for "${hostname}" in a test`);
        }
        return orig(hostname, ...rest);
      };
    }
  }
}
