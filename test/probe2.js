import { FJTPServer, FJTPClient } from './build/protocol.js';
const P = '\\\\.\\pipe\\fjtp-probe2-' + process.pid;
const srv = new FJTPServer().onConnection(s => { s.on('error', () => {}); s.onRequest(() => { s.network.socket.destroy(); return 1; }); });
await new Promise(r => srv.listen(P, r));
const c = new FJTPClient(); const t0 = Date.now();
c.on('error', e => console.log('error', e.code)); c.on('close', () => console.log('client close event at', Date.now() - t0, 'ms'));
await new Promise(r => c.connect(P, r));
await c.rpc('x', 1500).catch(e => console.log('rpc rejected:', e.message, 'at', Date.now() - t0, 'ms'));
process.exit(0);
