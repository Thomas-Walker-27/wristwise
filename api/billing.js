import { database } from '../lib/database.js';
import { createBillingHandler } from '../lib/billing.js';
export default createBillingHandler(database);
