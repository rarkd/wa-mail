import PostalMime from "postal-mime";

export default {
  async email(message, env, ctx) {
    const raw = await new Response(message.raw).arrayBuffer();
    const parsed = await new PostalMime().parse(raw);

    const res = await fetch(env.WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Secret": env.WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        from: message.from,
        to: message.to,
        subject: parsed.subject,
        text: parsed.text,
        html: parsed.html,
        date: parsed.date,
      }),
    });

    if (!res.ok) {
      message.setReject("Webhook error: " + res.status);
    }
  },
};
