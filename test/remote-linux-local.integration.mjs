import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

const innerScript = `
import assert from 'node:assert/strict';
import { RemotePyLspManager, createFetchHandler } from '/mnt/d/workspace/dsh-py-nav/lib/index.js';

const mgr = new RemotePyLspManager({ transport: 'local', remoteRoot: '', server: 'auto' });
const handler = createFetchHandler(mgr);

const post = async (body) => {
  const res = await handler(new Request('http://127.0.0.1/api/py-nav', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
};

const findPos = (text, needle) => {
  const lines = text.split(/\\r?\\n/);
  for (let i = 0; i < lines.length; i++) {
    const col = lines[i].indexOf(needle);
    if (col !== -1) return { line: i, character: col + 1 };
  }
  throw new Error('Could not find ' + needle);
};

const mainFile = await post({ action: 'read', path: '/home/grizz/py-lsp-demo/src/demo/main.py' });
const def = await post({
  action: 'definition',
  path: '/home/grizz/py-lsp-demo/src/demo/main.py',
  position: findPos(mainFile.text, 'find_by_priority('),
});
assert.equal(def.locations[0].relativePath, 'src/demo/services.py');
assert.equal(def.locations[0].range.start.line, 14);

const modelsFile = await post({ action: 'read', path: '/home/grizz/py-lsp-demo/src/demo/models.py' });
const refs = await post({
  action: 'references',
  path: '/home/grizz/py-lsp-demo/src/demo/models.py',
  position: findPos(modelsFile.text, 'TaskItem:'),
});
assert.ok(refs.locations.length >= 6, 'expected cross-file references');

const st = await post({ action: 'status' });
assert.equal(st.state, 'ready');
assert.equal(st.config.remoteRoot, '/home/grizz/py-lsp-demo');
assert.equal(st.resolvedServer, 'ty');

console.log('ZERO-CONFIG LINUX LOCAL + FETCH API OK:', JSON.stringify({
  remoteRoot: st.config.remoteRoot,
  engine: st.resolvedServer,
  target: st.targetLabel,
  defTarget: def.locations[0].relativePath + ':' + (def.locations[0].range.start.line + 1),
  refsCount: refs.locations.length,
}));
mgr.dispose();
`

const b64 = Buffer.from(innerScript, 'utf8').toString('base64')
const cmd = `export PATH="$HOME/node/bin:$HOME/.local/bin:$PATH"; echo ${b64} | base64 -d > /tmp/dsh-py-lsp-local-test.mjs && node /tmp/dsh-py-lsp-local-test.mjs; code=$?; rm -f /tmp/dsh-py-lsp-local-test.mjs; exit $code`
const out = execFileSync('wsl.exe', ['-d', 'Ubuntu', '--', 'bash', '-lc', cmd], { encoding: 'utf8' })
console.log(out.trim())
assert.ok(out.includes('ZERO-CONFIG LINUX LOCAL + FETCH API OK:'), 'Expected success marker from WSL local test')
