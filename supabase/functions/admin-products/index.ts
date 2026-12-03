import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// admin-products, version 3 (draft support). NOT DEPLOYED YET.
// Version 2 is live on project dnmzzckeuctnkqbphwdg. Changes from v2:
//   - is_published is a writable product field, so products can be saved hidden
//     (draft) and published later. The storefront already only reads rows where
//     is_published is true (RLS "public read products"), so drafts never show.
//   - new "listProducts" action: the admin reads every row, drafts included, with
//     the service role (RLS hides drafts from the admin's own session).
//   - new "setPublished" action: publish or hide many products in one call.
//   - new "getProductExtras" action: a product's photos and variants, drafts included.
//   - insertProduct now keeps to the same allowed field list as updateProduct
//     (v2 inserted whatever columns the caller sent).
// Deploy: supabase functions deploy admin-products --project-ref dnmzzckeuctnkqbphwdg

// The one Supabase Auth user allowed to write products (emporiumelectric@gmail.com).
// Not a secret -- a user id on its own grants nothing without a valid session JWT
// for that same user, which is what auth.getUser() below actually verifies.
const ADMIN_USER_ID = "21e0db6b-373f-4793-93ac-b82ba79e569d";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BUCKET = "product-photos";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Fields callers are allowed to write on the products row. Keeps the Edge
// Function from becoming an arbitrary-column proxy.
const PRODUCT_FIELDS = ["Name", "Brand", "Category", "Spec", "Price", "Photo_url", "in_stock", "is_published"];

function pickProductFields(product: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const k of PRODUCT_FIELDS) if (k in product) out[k] = product[k];
  return out;
}

async function cascadeDeleteProducts(admin: ReturnType<typeof createClient>, ids: number[]) {
  if (ids.length === 0) return 0;
  const { error: imgErr } = await admin.from("product_images").delete().in("product_id", ids);
  if (imgErr) throw new Error(imgErr.message);
  const { error: varErr } = await admin.from("product_variants").delete().in("product_id", ids);
  if (varErr) throw new Error(varErr.message);
  const { error: prodErr } = await admin.from("products").delete().in("id", ids);
  if (prodErr) throw new Error(prodErr.message);
  return ids.length;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Missing Authorization bearer token" }, 401);

  // Verify the caller's session JWT against Supabase Auth (not the anon key --
  // a real logged-in user's token) and confirm it's the admin account.
  const callerClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: userData, error: userErr } = await callerClient.auth.getUser(token);
  if (userErr || !userData?.user) return json({ error: "Invalid or expired session" }, 401);
  if (userData.user.id !== ADMIN_USER_ID) return json({ error: "Not authorized" }, 403);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const action = body?.action;

  try {
    if (action === "listProducts") {
      // Every product, drafts included, newest first. Paged to stay under the
      // PostgREST row cap as the catalogue grows past 1,000.
      const rows: unknown[] = [];
      for (let from = 0; from < 20000; from += 1000) {
        const { data, error } = await admin.from("products").select("*").order("id", { ascending: false })
          .range(from, from + 999);
        if (error) return json({ error: error.message }, 500);
        rows.push(...(data || []));
        if (!data || data.length < 1000) break;
      }
      return json({ products: rows });
    }

    if (action === "getProductExtras") {
      // Photos and variants of one product, drafts included (RLS hides a draft's
      // child rows from the admin's own session).
      const { id } = body;
      if (!id) return json({ error: "id is required" }, 400);
      const { data: images, error: iErr } = await admin.from("product_images").select("*").eq("product_id", id).order("sort_order");
      if (iErr) return json({ error: iErr.message }, 500);
      const { data: variants, error: vErr } = await admin.from("product_variants").select("*").eq("product_id", id);
      if (vErr) return json({ error: vErr.message }, 500);
      return json({ images: images || [], variants: variants || [] });
    }

    if (action === "setPublished") {
      const { ids, published } = body;
      if (!Array.isArray(ids) || !ids.length) return json({ error: "ids array is required" }, 400);
      if (typeof published !== "boolean") return json({ error: "published must be true or false" }, 400);
      const { data, error } = await admin.from("products").update({ is_published: published }).in("id", ids).select("id");
      if (error) return json({ error: error.message }, 500);
      return json({ updated: (data || []).length });
    }

    if (action === "uploadImage") {
      const { path, contentType, dataBase64 } = body;
      if (!path || !dataBase64) return json({ error: "path and dataBase64 are required" }, 400);
      const bytes = base64ToBytes(dataBase64);
      const { error } = await admin.storage.from(BUCKET).upload(path, bytes, {
        contentType: contentType || "image/jpeg",
        upsert: true,
      });
      if (error) return json({ error: error.message }, 500);
      const { data: pub } = admin.storage.from(BUCKET).getPublicUrl(path);
      return json({ url: pub.publicUrl });
    }

    if (action === "insertProduct") {
      const { product } = body;
      if (!product || typeof product !== "object" || Array.isArray(product)) return json({ error: "product object is required" }, 400);
      const fields = pickProductFields(product);
      if (!fields.Name) return json({ error: "Name is required" }, 400);
      const { data, error } = await admin.from("products").insert(fields).select();
      if (error) return json({ error: error.message }, 500);
      return json({ product: data[0] });
    }

    if (action === "updateProduct") {
      const { id, product } = body;
      if (!id) return json({ error: "id is required" }, 400);
      if (!product || typeof product !== "object") return json({ error: "product object is required" }, 400);
      const fields = pickProductFields(product);
      if (Object.keys(fields).length === 0) return json({ error: "no updatable fields in product" }, 400);
      const { data, error } = await admin.from("products").update(fields).eq("id", id).select();
      if (error) return json({ error: error.message }, 500);
      if (!data.length) return json({ error: "Product not found: " + id }, 404);
      return json({ product: data[0] });
    }

    if (action === "deleteProduct") {
      const { id } = body;
      if (!id) return json({ error: "id is required" }, 400);
      const deleted = await cascadeDeleteProducts(admin, [id]);
      return json({ deleted });
    }

    if (action === "deleteProducts") {
      const { ids } = body;
      if (!Array.isArray(ids) || !ids.length) return json({ error: "ids array is required" }, 400);
      const deleted = await cascadeDeleteProducts(admin, ids);
      return json({ deleted });
    }

    if (action === "deleteByBrand") {
      const { brand } = body;
      if (!brand) return json({ error: "brand is required" }, 400);
      const { data: rows, error: selErr } = await admin
        .from("products")
        .select("id")
        .eq("Brand", brand);
      if (selErr) return json({ error: selErr.message }, 500);
      const ids = (rows || []).map((r: any) => r.id);
      const deleted = await cascadeDeleteProducts(admin, ids);
      return json({ deleted });
    }

    if (action === "insertImages") {
      const { records } = body;
      if (!Array.isArray(records) || !records.length) return json({ error: "records array is required" }, 400);
      const { data, error } = await admin.from("product_images").insert(records).select();
      if (error) return json({ error: error.message }, 500);
      return json({ images: data });
    }

    if (action === "deleteImage") {
      const { id } = body;
      if (!id) return json({ error: "id is required" }, 400);
      const { error } = await admin.from("product_images").delete().eq("id", id);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    if (action === "replaceVariants") {
      const { product_id, variants } = body;
      if (!product_id) return json({ error: "product_id is required" }, 400);
      const { error: delErr } = await admin.from("product_variants").delete().eq("product_id", product_id);
      if (delErr) return json({ error: delErr.message }, 500);
      if (Array.isArray(variants) && variants.length) {
        const records = variants.map((v: any) => ({ ...v, product_id }));
        const { data, error: insErr } = await admin.from("product_variants").insert(records).select();
        if (insErr) return json({ error: insErr.message }, 500);
        return json({ variants: data });
      }
      return json({ variants: [] });
    }

    return json({ error: "Unknown action: " + action }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
