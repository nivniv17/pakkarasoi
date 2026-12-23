import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://wvbxrmpujjwmmwaftnud.supabase.co';

function keyIsValid(given: string) {
  const a = Buffer.from(given);
  const b = Buffer.from(process.env.MCP_KEY || '');
  return b.length >= 24 && a.length === b.length && timingSafeEqual(a, b);
}

const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] });
const fail = (message: string) => ({ ...reply({ error: message }), isError: true });

function buildServer() {
  const db = createClient(SUPABASE_URL, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
  const server = new McpServer({ name: 'pakkarasoi', version: '1.0.0' });

  server.registerTool('get_kitchen_data', {
    description: "Saved data for Ramesh's Institutional Kitchen: ingredients with current stock, unit, supplier and price; approved recipes with quantity per person; meal plans; and pending purchase orders. Use only these figures and report anything missing instead of guessing.",
    inputSchema: {},
    annotations: { readOnlyHint: true }
  }, async () => {
    const results = await Promise.all([
      db.from('ingredient_stock').select('id,name,unit,available,unit_price,supplier'),
      db.from('recipes').select('id,name,recipe_items(ingredient_id,qty_per_person)').eq('approved', true),
      db.from('meal_plans').select('id,plan_date,meal_type,headcount,meal_plan_recipes(recipe_id)'),
      db.from('purchase_orders').select('id,meal_plan_id,status,purchase_order_items(ingredient_id,quantity)').eq('status', 'pending')
    ]);
    const bad = results.find(r => r.error);
    if (bad) return fail(bad.error!.message);
    const [ingredients, recipes, meal_plans, pending_orders] = results.map(r => r.data);
    return reply({ note: 'Sample demo data. Prices are in INR.', ingredients, recipes, meal_plans, pending_orders });
  });

  server.registerTool('create_purchase_order_draft', {
    description: 'Save pending purchase orders (one per supplier) for a saved meal plan. Call get_kitchen_data first and order only the shortfall: requirement minus available stock. Prices come from the database. This cannot approve orders; a manager does that in the PakkaRasoi app.',
    inputSchema: {
      meal_plan_id: z.number().int().positive(),
      items: z.array(z.object({ ingredient_id: z.number().int().positive(), quantity: z.number().positive() })).min(1)
    }
  }, async ({ meal_plan_id, items }) => {
    const { data, error } = await db.rpc('create_purchase_order_draft', { p_plan: meal_plan_id, p_items: items });
    return error ? fail(error.message) : reply({ orders: data });
  });

  return server;
}

export default async function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  const key = new URL(req.url || '/', 'http://x').searchParams.get('key') || '';
  if (!keyIsValid(key)) { res.statusCode = 404; return res.end('Not found'); }
  if (req.method !== 'POST') { res.statusCode = 405; return res.end('Method not allowed'); }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
