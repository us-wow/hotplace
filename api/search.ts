// Vercel Edge Function — Gemini API 프록시
// API 키를 서버에서만 사용하므로 클라이언트에 노출되지 않음
// 환경변수: GEMINI_API_KEY (Vercel 대시보드에서 설정)

export const config = {
  runtime: 'edge',
};

// 간단한 IP 기반 rate limit (메모리, 인스턴스 단위)
// 운영 시 Upstash Redis 등으로 교체 권장
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT = 30; // 분당 30회
const WINDOW_MS = 60_000;

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const record = rateLimitMap.get(ip);

  if (!record || now > record.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  if (record.count >= RATE_LIMIT) return false;
  record.count += 1;
  return true;
}

// 검색어로 한국/일본 판별 → 현지 검색 소스 우선순위 결정
function detectRegion(query: string): 'KR' | 'JP' | 'GLOBAL' {
  // 일본어 (히라가나/가타카나/한자) 포함
  if (/[\u3040-\u309f\u30a0-\u30ff]/.test(query)) return 'JP';
  // 일본 도시명 / 영문 일본 지명
  const jpKeywords = [
    '도쿄', '오사카', '교토', '후쿠오카', '삿포로', '오키나와', '나고야', '요코하마',
    '시부야', '신주쿠', '아사쿠사', '긴자', '하라주쿠', '롯폰기', '나라', '닛코',
    'tokyo', 'osaka', 'kyoto', 'fukuoka', 'sapporo', 'shibuya', 'shinjuku',
  ];
  const lower = query.toLowerCase();
  if (jpKeywords.some(k => lower.includes(k.toLowerCase()))) return 'JP';
  // 한글 포함 → 한국
  if (/[\uac00-\ud7af]/.test(query)) return 'KR';
  return 'GLOBAL';
}

const PROMPTS = {
  KR: (q: string, cat: string, sub: string) =>
    `Search Naver and Korean blogs/communities for the 6 most popular ${sub === '전체' ? `${cat} spots` : `${sub} (within ${cat})`} in "${q}". 
Prioritize sources: Naver Map reviews, Naver blogs, Instagram trending, 망고플레이트.
Return places with verifiable popularity (mentioned across multiple sources).`,

  JP: (q: string, cat: string, sub: string) =>
    `Search Tabelog (食べログ), Google Maps Japan, and Japanese travel sites for 6 most popular ${sub === '전체' ? `${cat} spots` : `${sub} (within ${cat})`} in "${q}".
Prioritize sources: Tabelog ratings 3.5+, Google Maps 4.0+, tabelog.com, retty.me.
For Korean travelers — note any places that are particularly Korean-friendly.`,

  GLOBAL: (q: string, cat: string, sub: string) =>
    `Search Google Maps, TripAdvisor, and major local review sites for 6 most popular ${sub === '전체' ? `${cat} spots` : `${sub} (within ${cat})`} in "${q}".
Use the most trusted local source for that region.`,
};

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  // Rate limit
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0] ?? 'unknown';
  if (!checkRateLimit(ip)) {
    return new Response(JSON.stringify({ error: 'Rate limit exceeded. 1분 후 다시 시도해주세요.' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'Server misconfigured: API key missing' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let body: { query: string; category: string; subCategory: string };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { query, category, subCategory } = body;
  if (!query || !category || !subCategory) {
    return new Response(JSON.stringify({ error: 'Missing fields: query, category, subCategory' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const region = detectRegion(query);
  const regionPrompt = PROMPTS[region](query, category, subCategory);

  // Gemini는 googleSearch tool 사용 시 JSON 응답 스키마와 충돌하므로
  // 자유 텍스트로 받고 클라이언트에서 파싱하는 전략 → 여기서는 후처리 JSON 변환
  // 안정 모델 사용
  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=${apiKey}`;

  const promptText = `${regionPrompt}

For each of 6 places, output ONLY valid JSON in this exact format (no markdown, no commentary):
[
  {
    "name": "장소명",
    "category": "${category}",
    "subCategory": "${subCategory}",
    "description": "1-2 문장의 매력적인 한국어 설명",
    "whyFamous": "사람들이 왜 가는지 한국어로 (실제 리뷰 근거)",
    "recommendation": "대표 메뉴/시그니처",
    "rating": 4.5,
    "sourceHint": "정보 출처 (예: Tabelog, 네이버블로그)"
  }
]

Return ONLY the JSON array. Begin with [ and end with ]. ${
    region === 'JP'
      ? 'IMPORTANT: For Japanese places, write the name in Korean katakana/hangul AND include the original Japanese name in parentheses, like "이치란 (一蘭)".'
      : ''
  }`;

  const geminiBody = {
    contents: [{ role: 'user', parts: [{ text: promptText }] }],
    tools: [{ google_search: {} }],
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 4096,
    },
  };

  try {
    const upstream = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(geminiBody),
    });

    if (!upstream.ok || !upstream.body) {
      const errText = await upstream.text();
      console.error('Gemini API error:', errText);
      return new Response(
        JSON.stringify({ error: 'Upstream API error', detail: errText.slice(0, 500) }),
        { status: 502, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 클라이언트로 SSE 스트림 그대로 전달 (region 정보 헤더로 추가)
    return new Response(upstream.body, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Detected-Region': region,
      },
    });
  } catch (err) {
    console.error('Edge fn error:', err);
    return new Response(JSON.stringify({ error: 'Internal error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
