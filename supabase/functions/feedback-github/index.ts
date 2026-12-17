// Admin-only Edge Function: creates a GitHub Issue in hidicker/osabooks for a
// feedback_posts row and links github_issue_number + github_issue_url back.
// Requires site_admin_ok() on the caller's JWT and GITHUB_FEEDBACK_TOKEN secret.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GITHUB_REPO = Deno.env.get("GITHUB_FEEDBACK_REPO") ?? "hidicker/osabooks";

const ALLOWED_ORIGINS = new Set([
  "https://osabooks.app",
  "https://demo.osabooks.app",
  "https://direct.osabooks.app",
  "https://pro.osabooks.app",
  "http://127.0.0.1:3210",
  "http://localhost:3210",
]);

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://osabooks.app",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

Deno.serve(async (req) => {
  const headers = corsHeaders(req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers });

  const ghToken = Deno.env.get("GITHUB_FEEDBACK_TOKEN") ?? "";
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!ghToken) {
    return new Response(JSON.stringify({ error: "GITHUB_FEEDBACK_TOKEN not configured" }), {
      status: 503,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }

  const authHeader = req.headers.get("authorization") ?? "";
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } },
  });

  const { data: isAdmin, error: adminErr } = await userClient.rpc("feedback_is_admin");
  if (adminErr || isAdmin !== true) {
    return new Response(JSON.stringify({ error: "Site admin access required" }), {
      status: 403,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }

  let postId = "";
  try {
    const body = (await req.json()) as { postId?: string };
    postId = typeof body.postId === "string" ? body.postId.trim() : "";
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }
  if (!/^[0-9a-f-]{36}$/i.test(postId)) {
    return new Response(JSON.stringify({ error: "Invalid postId" }), {
      status: 400,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }

  const adminClient = createClient(supabaseUrl, serviceKey);
  const { data: post, error: postErr } = await adminClient
    .from("feedback_posts")
    .select("id, kind, title, body, author_name, app_context, github_issue_number, github_issue_url")
    .eq("id", postId)
    .single();

  if (postErr || !post) {
    return new Response(JSON.stringify({ error: "Feedback post not found" }), {
      status: 404,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }
  if (post.github_issue_number) {
    return new Response(
      JSON.stringify({ number: post.github_issue_number, url: post.github_issue_url }),
      { status: 200, headers: { ...headers, "Content-Type": "application/json" } },
    );
  }

  const label = post.kind === "bug" ? "bug" : "enhancement";
  const issueBody = [
    post.body?.trim() || "_No additional details provided._",
    "",
    "---",
    `- **Feedback portal ID:** \`${post.id}\``,
    `- **Submitted by:** ${post.author_name || "OsaBooks user"}`,
    ...(post.app_context ? [`- **App context:** ${post.app_context}`] : []),
  ].join("\n");

  const ghRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/issues`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: post.title,
      body: issueBody,
      labels: ["from-portal", label],
    }),
  });

  if (!ghRes.ok) {
    const detail = await ghRes.text();
    return new Response(JSON.stringify({ error: `GitHub API error (${ghRes.status})`, detail: detail.slice(0, 300) }), {
      status: 502,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }

  const created = (await ghRes.json()) as { number: number; html_url: string };
  const { error: updErr } = await adminClient
    .from("feedback_posts")
    .update({
      github_issue_number: created.number,
      github_issue_url: created.html_url,
      updated_at: new Date().toISOString(),
    })
    .eq("id", post.id);

  if (updErr) {
    return new Response(
      JSON.stringify({ error: "Created GitHub issue but failed to save link", number: created.number, url: created.html_url }),
      { status: 500, headers: { ...headers, "Content-Type": "application/json" } },
    );
  }

  return new Response(JSON.stringify({ number: created.number, url: created.html_url }), {
    status: 200,
    headers: { ...headers, "Content-Type": "application/json" },
  });
});
