/** Local browser fixture for manually exercising the real /ops UI. */
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://placeholder:27017/dummy';
process.env.MONGODB_DB_NAME = 'test_ops_browser';
process.env.REDIS_URL ||= 'redis://placeholder:6379';
process.env.TELEGRAM_BOT_TOKEN ||= 'dummy';
process.env.AI_PROVIDER_MODE = 'mock';
process.env.AGENT_ENV = 'local';
process.env.DISABLE_QUEUE = '1';
process.env.DRY_RUN = 'true';
process.env.DASHBOARD_TOKEN = 'browser-smoke-token-0123456789';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: process.env.MONGODB_DB_NAME });
const { createOpsApiRouter } = await import('../../dist/ops/api.js');
const { createOpsPageRouter } = await import('../../dist/ops/page.js');
const { createDashboardRouter } = await import('../../dist/dashboard/api.js');
const { __setDashboardBrandsForTest } = await import('../../dist/dashboard/api.js');
const { Lead } = await import('../../dist/db/models/lead.js');

__setDashboardBrandsForTest(['acme']);
await Lead.create({
  brand: 'acme', source: 'manual', business_name: 'Browser Test Bakes', owner_name: 'Asha Mehta',
  geo: { area: 'Adajan', city: 'Surat', state: 'Gujarat' }, pipeline_stage: 'engaged', tier: 'A',
  deal_weight: 64, icp_score: 82, channels: { email: { address: 'asha@example.com', verified: true },
    whatsapp: { number: '+910000010149' }, instagram: { handle: 'browsertestbakes' }, website: 'https://example.com' },
  engagement: { review_status: 'approved' },
});

const app = express();
app.use('/api/ops', createOpsApiRouter());
app.use('/api/dashboard', createDashboardRouter());
app.use('/ops', createOpsPageRouter());
const server = app.listen(4611, '127.0.0.1', () => {
  console.log('OPS_BROWSER_URL=http://127.0.0.1:4611/ops/?token=browser-smoke-token-0123456789&brand=acme');
});

async function close() {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongod.stop();
  process.exit(0);
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
