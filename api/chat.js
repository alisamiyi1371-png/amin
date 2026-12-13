export const config = {
  runtime: 'edge',
};

export default async function handler(req) {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  try {
    const { messages, model = 'llama-3.3-70b-versatile', temperature = 0.7 } = await req.json();

    if (!Array.isArray(messages) || messages.length === 0) {
      return Response.json({ error: 'پیام نامعتبر است.' }, { status: 400 });
    }

    const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: Math.min(Math.max(Number(temperature) || 0.7, 0), 1.5),
        stream: true,
      }),
    });

    if (!groqRes.ok) {
      const errData = await groqRes.json().catch(() => ({}));
      return Response.json(
        { error: errData.error?.message || 'خطا در ارتباط با Groq' },
        { status: groqRes.status }
      );
    }

    return new Response(groqRes.body, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
    });
  } catch (err) {
    return Response.json({ error: 'خطای سرور: ' + err.message }, { status: 500 });
  }
}
