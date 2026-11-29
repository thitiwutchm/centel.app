// Files ChatGPT hands to create_draft / attach_file (openai/fileParams): fetched once, checked
// to be a picture or PDF, size-capped, and never from private addresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { downloadFile } from '../src/acc/mcp.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PDF = Buffer.from('%PDF-1.7\n%âãÏÓ\n');

test('acc mcp file: private addresses and plain http are refused', async () => {
  delete process.env.ACC_FILE_ALLOW_PRIVATE;
  assert.match((await downloadFile({ download_url: 'http://example.com/a.png' })).error, /https/);
  assert.match((await downloadFile({ download_url: 'https://127.0.0.1/a.png' })).error, /cannot be reached/);
  assert.match((await downloadFile({ download_url: 'https://localhost/a.png' })).error, /cannot be reached/);
  assert.match((await downloadFile('chat_upload')).error, /did not come through/);
  assert.match((await downloadFile(null)).error, /no file/);
});

test('acc mcp file: pictures and PDFs come through, other files and redirects are checked', async () => {
  process.env.ACC_FILE_ALLOW_PRIVATE = '1';
  const srv = http.createServer((req, res) => {
    if (req.url === '/bill.png') return res.end(PNG);
    if (req.url === '/bill.pdf') return res.end(PDF);
    if (req.url === '/hop') { res.writeHead(302, { location: '/bill.pdf' }); return res.end(); }
    if (req.url === '/big') { res.writeHead(200); res.write(PNG); res.end(Buffer.alloc(11 * 1024 * 1024)); return; }
    if (req.url === '/gone') { res.writeHead(404); return res.end(); }
    res.end('<html>hello</html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const png = await downloadFile({ download_url: `${base}/bill.png`, file_id: 'f', file_name: 'bill.png' });
    assert.equal(png.type, 'image/png');
    assert.equal(png.ext, 'png');
    assert.equal(png.name, 'bill.png');
    assert.equal((await downloadFile({ download_url: `${base}/hop` })).type, 'application/pdf');
    assert.equal((await downloadFile(null, `${base}/bill.pdf`)).ext, 'pdf');
    assert.match((await downloadFile({ download_url: `${base}/page` })).error, /not a picture/);
    assert.match((await downloadFile({ download_url: `${base}/big` })).error, /10 MB/);
    assert.match((await downloadFile({ download_url: `${base}/gone` })).error, /404/);
  } finally {
    srv.close();
    delete process.env.ACC_FILE_ALLOW_PRIVATE;
  }
});
