import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Wait only before an independent measurement. Once an animation or input
// test has started, any obstruction or misdirected hit is still a hard failure.
export async function waitForFixture(output, title, ready, timeoutMs = 30000) {
  if (await ready()) return 0;
  const marker = path.join(output, 'waiting-for-host.json');
  const waitingAt = Date.now();
  fs.writeFileSync(marker, JSON.stringify({ waitingAt, title, timeoutMs }));
  try {
    console.log('Waiting for the isolated test window: ' + title);
    while (Date.now() - waitingAt < timeoutMs) {
      await delay(350);
      if (await ready()) return Date.now() - waitingAt;
    }
    throw new Error('Fixture still obstructed before sampling: ' + title);
  } finally {
    fs.rmSync(marker, { force: true });
  }
}
