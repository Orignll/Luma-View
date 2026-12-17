const { spawn } = require('child_process');
const electronPath = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = process.argv.slice(2);
const targetArgs = args.length > 0 ? args : ['.'];

const child = spawn(electronPath, targetArgs, {
  stdio: 'inherit',
  env,
  windowsHide: false
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
