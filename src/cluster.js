import cluster from 'cluster';
import os from 'os';
import { config } from './config.js';

const workers = Math.min(config.webConcurrency, os.cpus().length || 1);

if (workers > 1 && cluster.isPrimary) {
  console.log(`Primary ${process.pid} forking ${workers} workers`);
  for (let i = 0; i < workers; i++) {
    cluster.fork();
  }
  cluster.on('exit', (worker, code) => {
    console.warn(`Worker ${worker.process.pid} exited (${code}), restarting...`);
    cluster.fork();
  });
} else {
  await import('./index.js');
}
