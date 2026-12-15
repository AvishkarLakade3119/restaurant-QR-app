'use strict';

const config = require('./config');
const logger = require('./logger');
const database = require('./db');
const hub = require('./hub');
const lifecycle = require('./lifecycle');
const { createApp, startJobs } = require('./app');
const pkg = require('../package.json');

function checkProductionConfig() {
  if (!config.isProd) return;
  const { errors, warnings } = require('../scripts/check-prod-env').check(process.env);
  errors.forEach((m) => logger.warn('production config problem: ' + m));
  warnings.forEach((m) => logger.info('production config note: ' + m));
  if (errors.length && config.STRICT_PROD_CHECK) {
    throw new Error(`Refusing to start (STRICT_PROD_CHECK): ${errors.length} blocking configuration problem(s), see the log lines above.`);
  }
}

function start() {
  checkProductionConfig();

  const owner = database.seedOwner();
  if (config.SEED_DEMO_DATA) database.seedDemo();

  const app = createApp();
  const stopJobs = startJobs();
  const server = app.listen(config.PORT, config.HOST, () => {
    if (config.isProd) {
      logger.info('server started', {
        version: pkg.version,
        commit: process.env.GIT_SHA || 'unknown',
        port: config.PORT,
        appUrl: config.APP_URL,
        payments: require('./services/payments').paymentMode(),
      });
      if (owner) logger.info('first start: owner account created', { email: owner.email });
    } else {
      const line = '='.repeat(60);
      console.log(line);
      console.log(`Restaurant QR app running on port ${config.PORT} (${config.NODE_ENV})`);
      console.log(`Guest ordering page : ${config.APP_URL}/order`);
      console.log(`Staff / admin portal: ${config.APP_URL}/admin`);
      console.log(`Master QR image     : ${config.APP_URL}/qr.svg`);
      console.log(`Online payments     : ${require('./services/payments').paymentMode()}`);
      if (owner) {
        console.log(line);
        console.log('FIRST START: owner account created');
        console.log(`  Email   : ${owner.email}`);
        console.log(`  Password: ${owner.password || '(the ADMIN_PASSWORD you set)'}`);
        if (owner.password) console.log('  Change this password after signing in (Admin > Account).');
      }
      console.log(line);
    }
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    logger.info('shutdown requested', { signal, drainMs: config.SHUTDOWN_DRAIN_MS });
    // 1) /readyz starts answering 503 so the load balancer stops sending new traffic
    lifecycle.startDraining();
    // 2) keep serving briefly while it notices, then close connections and the database
    setTimeout(() => {
      stopJobs();
      hub.closeAll();
      server.close(() => {
        try {
          database.db.pragma('wal_checkpoint(TRUNCATE)');
          database.db.close();
        } catch (_) {
          /* ignore */
        }
        logger.info('shutdown complete');
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 8000).unref();
    }, config.SHUTDOWN_DRAIN_MS);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => logger.error('unhandled rejection', { err: e }));
  return { app, server };
}

if (require.main === module) {
  try {
    start();
  } catch (e) {
    logger.error('startup failed', { err: e });
    process.exit(1);
  }
}

module.exports = { start };
