import { database } from '../lib/database.js';
import { createWebhookHandler } from '../lib/stripe-webhook.js';
export const config = { api: { bodyParser: false } };
export default createWebhookHandler(database);
