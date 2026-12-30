const { FJTPServer } = await import(process.argv[2]);
new FJTPServer().onConnection(s => { s.on('error', () => {}); s.onRequest(m => m); }).listen(process.argv[3], () => process.send('ready'));
