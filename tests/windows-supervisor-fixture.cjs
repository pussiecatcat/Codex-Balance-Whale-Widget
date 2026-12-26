'use strict';

// Loaded only in the Windows test process for the macOS supervisor. Windows
// has no #!/bin/sh launchers, so start precisely the fixture's .cjs probe
// with Node. Keep the real child, pipes, exit codes, watchdog and bridge.
const cp = require('node:child_process');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const plugin = process.argv[process.argv.indexOf('--plugin-root') + 1];
const probe = path.join(plugin, 'probe.cjs');
const launch = cp.spawn;
cp.spawn = function (program, args, options) {
  if (program === probe) return launch(process.execPath, [probe, ...args], { ...options, windowsHide: true });
  return launch(program, args, { ...options, windowsHide: true });
};
syncBuiltinESMExports();

// TerminateProcess cannot dispatch a graceful SIGTERM on Windows. Relay the
// request to the real handler. An IPC handle must never keep this test alive:
// it specifically checks whether the supervisor survives without children.
process.once('message', signal => {
  if (signal === 'SIGTERM') process.emit('SIGTERM');
});
process.channel.unref();
