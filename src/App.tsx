import { useState, useEffect, useRef, useCallback } from 'react';
import { Search, Coffee, Utensils, Sparkles, Navigation, Star, X, AlertCircle, ExternalLink } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';

type Place = {
  name: string;
  category: '맛집' | '카페' | '놀거리';
  subCategory: string;
  description: string;
  whyFamous: string;
  recommendation: string;
  rating: number;
  sourceHint?: string;
};

const categories = {
  '맛집': ['전체', '한식', '일식', '중식', '양식', '고기/구이', '술집/포차'],
  '카페': ['전체', '디저트', '로스터리', '대형카페', '조용한', '뷰맛집'],
  '놀거리': ['전체', '팝업/전시', '액티비티', '공원/산책', '소품샵', '실내'],
} as const;

const categoryIcons = {
  '맛집': Utensils,
  '카페': Coffee,
  '놀거리': Sparkles,
};

const CACHE_KEY = 'hotplace_cache_v2';
const CACHE_TTL = 1000 * 60 * 60 * 24; // 24시간

type CacheEntry = { data: Place[]; region: string; timestamp: number };
type CacheStore = Record<string, CacheEntry>;

function loadCache(): CacheStore {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as CacheStore;
    const now = Date.now();
    return Object.fromEntries(
      Object.entries(parsed).filter(([, v]) => now - v.timestamp < CACHE_TTL)
    );
  } catch {
    return {};
  }
}

function saveCache(store: CacheStore) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(store));
  } catch {
    // quota 초과 시 비우고 재시도
    try {
      localStorage.removeItem(CACHE_KEY);
    } catch {}
  }
}

// 스트리밍 SSE 응답에서 누적 텍스트를 partial JSON으로 파싱
function parsePartialJsonArray(text: string): Place[] {
  // ```json 같은 마크다운 펜스 제거
  const cleaned = text.replace(/```json\s*|```\s*/g, '').trim();
  const startIdx = cleaned.indexOf('[');
  if (startIdx === -1) return [];

  // 완성된 객체들만 추출
  let depth = 0;
  let inString = false;
  let escape = false;
  let objStart = -1;
  const objects: string[] = [];

  for (let i = startIdx + 1; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;

    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart !== -1) {
        objects.push(cleaned.slice(objStart, i + 1));
        objStart = -1;
      }
    }
  }

  const places: Place[] = [];
  for (const objStr of objects) {
    try {
      const obj = JSON.parse(objStr);
      if (obj.name && obj.description) places.push(obj as Place);
    } catch {}
  }
  return places;
}

export default function App() {
  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<keyof typeof categories>('맛집');
  const [activeSubCategory, setActiveSubCategory] = useState<string>('전체');
  const [results, setResults] = useState<Place[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [region, setRegion] = useState<string | null>(null);
  const [recentSearches, setRecentSearches] = useState<string[]>([]);
  const [scrolled, setScrolled] = useState(false);

  const cacheRef = useRef<CacheStore>({});
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    cacheRef.current = loadCache();
    try {
      const recent = JSON.parse(localStorage.getItem('hotplace_recent') || '[]');
      if (Array.isArray(recent)) setRecentSearches(recent.slice(0, 5));
    } catch {}
  }, []);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const addRecentSearch = (q: string) => {
    if (!q || q.startsWith('내 주변')) return;
    setRecentSearches(prev => {
      const next = [q, ...prev.filter(p => p !== q)].slice(0, 5);
      try { localStorage.setItem('hotplace_recent', JSON.stringify(next)); } catch {}
      return next;
    });
  };

  const performSearch = useCallback(
    async (searchQuery: string, category: keyof typeof categories, subCategory: string) => {
      if (!searchQuery.trim()) return;

      const cacheKey = `${searchQuery}::${category}::${subCategory}`;
      const cached = cacheRef.current[cacheKey];
      if (cached) {
        setResults(cached.data);
        setRegion(cached.region);
        setError(null);
        return;
      }

      // 진행 중인 요청 취소
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setLoading(true);
      setError(null);
      setResults([]);

      try {
        const res = await fetch('/api/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: searchQuery, category, subCategory }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const errBody = await res.json().catch(() => ({ error: '알 수 없는 오류' }));
          throw new Error(errBody.error || `요청 실패 (${res.status})`);
        }

        const detectedRegion = res.headers.get('X-Detected-Region') || 'GLOBAL';
        setRegion(detectedRegion);

        const reader = res.body?.getReader();
        if (!reader) throw new Error('스트림을 열 수 없습니다');

        const decoder = new TextDecoder();
        let accumulated = '';
        let sseBuffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          sseBuffer += decoder.decode(value, { stream: true });
          // SSE 이벤트 단위로 분리
          const events = sseBuffer.split('\n\n');
          sseBuffer = events.pop() ?? '';

          for (const evt of events) {
            const dataLine = evt.split('\n').find(l => l.startsWith('data: '));
            if (!dataLine) continue;
            const dataStr = dataLine.slice(6);
            if (dataStr === '[DONE]') continue;

            try {
              const chunk = JSON.parse(dataStr);
              const parts = chunk?.candidates?.[0]?.content?.parts;
              if (parts) {
                for (const p of parts) {
                  if (p.text) accumulated += p.text;
                }
                const partial = parsePartialJsonArray(accumulated);
                if (partial.length > 0) setResults(partial);
              }
            } catch {}
          }
        }

        const finalResults = parsePartialJsonArray(accumulated);
        if (finalResults.length === 0) {
          throw new Error('결과를 찾지 못했어요. 다른 지역으로 검색해보세요.');
        }
        setResults(finalResults);
        cacheRef.current[cacheKey] = {
          data: finalResults,
          region: detectedRegion,
          timestamp: Date.now(),
        };
        saveCache(cacheRef.current);
        addRecentSearch(searchQuery);
      } catch (err: any) {
        if (err.name === 'AbortError') return;
        setError(err.message || '검색 중 오류가 발생했습니다');
        setResults([]);
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const handleSearch = () => {
    if (!query.trim()) return;
    performSearch(query, activeCategory, activeSubCategory);
  };

  const handleCategoryChange = (cat: keyof typeof categories) => {
    setActiveCategory(cat);
    setActiveSubCategory('전체');
    if (query.trim()) performSearch(query, cat, '전체');
  };

  const handleSubCategoryChange = (sub: string) => {
    setActiveSubCategory(sub);
    if (query.trim()) performSearch(query, activeCategory, sub);
  };

  const handleLocation = () => {
    if (!navigator.geolocation) {
      setError('이 브라우저는 위치 정보를 지원하지 않아요');
      return;
    }
    setLoading(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const { latitude, longitude } = pos.coords;
        // 역지오코딩: 무료 BigDataCloud API 사용 (키 불필요)
        try {
          const geoRes = await fetch(
            `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${latitude}&longitude=${longitude}&localityLanguage=ko`
          );
          const geo = await geoRes.json();
          const placeName = geo.locality || geo.city || geo.principalSubdivision || '내 주변';
          setQuery(placeName);
          performSearch(placeName, activeCategory, activeSubCategory);
        } catch {
          setError('위치 정보를 변환하지 못했어요');
          setLoading(false);
        }
      },
      () => {
        setError('위치 권한이 필요해요');
        setLoading(false);
      },
      { timeout: 8000 }
    );
  };

  const regionLabel = region === 'JP' ? '日本' : region === 'KR' ? '한국' : '';
  const showEmpty = !loading && !error && results.length === 0;

  return (
    <div className="min-h-screen bg-stone">
      {/* Sticky 헤더 */}
      <header
        className={`fixed top-0 inset-x-0 z-50 transition-all duration-300 ${
          scrolled ? 'bg-stone/85 backdrop-blur-xl border-b border-line/60' : 'bg-transparent'
        }`}
      >
        <div className="max-w-2xl mx-auto px-5 pt-5 pb-3">
          {/* 로고 */}
          <div className="flex items-center justify-between mb-4">
            <h1 className="font-display text-[22px] tracking-tight text-ink leading-none">
              <span className="italic">hotspot</span>
              <span className="text-accent">.</span>
            </h1>
            {regionLabel && (
              <motion.span
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                className="text-[10px] font-medium tracking-[0.2em] text-muted uppercase"
              >
                {regionLabel} mode
              </motion.span>
            )}
          </div>

          {/* 검색창 */}
          <div className="relative">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-muted" strokeWidth={2.2} />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
              placeholder="강남, 시부야, 도쿄..."
              className="w-full bg-white border border-line rounded-2xl pl-11 pr-20 py-3.5 text-[15px] text-ink placeholder:text-muted focus:border-ink focus:ring-0 outline-none transition-colors"
            />
            <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
              {query && (
                <button
                  onClick={() => { setQuery(''); setResults([]); setError(null); }}
                  className="p-1.5 text-muted hover:text-ink transition-colors"
                  aria-label="지우기"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
              <button
                onClick={handleLocation}
                className="p-1.5 text-muted hover:text-accent transition-colors"
                aria-label="내 주변"
              >
                <Navigation className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* 카테고리 */}
          <div className="flex gap-1.5 mt-3">
            {(Object.keys(categories) as Array<keyof typeof categories>).map((cat) => {
              const Icon = categoryIcons[cat];
              const active = activeCategory === cat;
              return (
                <button
                  key={cat}
                  onClick={() => handleCategoryChange(cat)}
                  className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-[13px] font-medium transition-all ${
                    active
                      ? 'bg-ink text-stone'
                      : 'bg-white border border-line text-muted hover:text-ink hover:border-muted'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" strokeWidth={2.2} />
                  {cat}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      <main className="max-w-2xl mx-auto px-5 pt-[210px] pb-20">
        {/* 서브카테고리 */}
        <div className="flex gap-1.5 overflow-x-auto no-scrollbar mb-6 -mx-5 px-5">
          {categories[activeCategory].map((sub) => {
            const active = activeSubCategory === sub;
            return (
              <button
                key={sub}
                onClick={() => handleSubCategoryChange(sub)}
                className={`flex-shrink-0 px-3 py-1.5 text-[12px] font-medium rounded-full transition-all ${
                  active
                    ? 'bg-ink text-stone'
                    : 'text-muted hover:text-ink'
                }`}
              >
                {sub}
              </button>
            );
          })}
        </div>

        {/* 에러 */}
        {error && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            className="mb-4 p-4 bg-white border border-line rounded-2xl flex items-start gap-3"
          >
            <AlertCircle className="w-4 h-4 text-accent mt-0.5 shrink-0" />
            <div className="text-[13px] text-ink leading-relaxed">{error}</div>
          </motion.div>
        )}

        {/* 결과 */}
        <AnimatePresence mode="popLayout">
          {loading && results.length === 0 && (
            <motion.div
              key="loading"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="py-20 text-center"
            >
              <div className="inline-flex items-center gap-3 text-muted text-[13px]">
                <div className="w-3 h-3 rounded-full bg-accent animate-pulse" />
                <span className="font-medium tracking-wide">현지에서 검색 중</span>
              </div>
            </motion.div>
          )}

          {showEmpty && (
            <motion.div
              key="empty"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="pt-12 pb-8"
            >
              <div className="text-center mb-10">
                <p className="font-display italic text-[42px] leading-[1.05] text-ink mb-3">
                  어디로<br />가시나요<span className="text-accent">?</span>
                </p>
                <p className="text-[13px] text-muted leading-relaxed">
                  한국이면 네이버, 일본이면 타베로그.<br />
                  현지 사람들이 진짜 가는 곳을 보여드려요.
                </p>
              </div>

              {recentSearches.length > 0 && (
                <div className="mb-6">
                  <p className="text-[10px] font-bold tracking-[0.2em] text-muted uppercase mb-2 px-1">
                    최근 검색
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {recentSearches.map(s => (
                      <button
                        key={s}
                        onClick={() => { setQuery(s); performSearch(s, activeCategory, activeSubCategory); }}
                        className="px-3 py-1.5 bg-white border border-line rounded-full text-[12px] text-ink hover:border-ink transition-colors"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <p className="text-[10px] font-bold tracking-[0.2em] text-muted uppercase mb-2 px-1">
                  추천 검색
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { label: '성수동', sub: '서울 · 카페거리' },
                    { label: '시부야', sub: '도쿄 · 트렌드' },
                    { label: '제주 애월', sub: '제주 · 바다뷰' },
                    { label: '오사카 도톤보리', sub: '오사카 · 먹거리' },
                  ].map(s => (
                    <button
                      key={s.label}
                      onClick={() => { setQuery(s.label); performSearch(s.label, activeCategory, activeSubCategory); }}
                      className="text-left p-3.5 bg-white border border-line rounded-xl hover:border-ink transition-colors group"
                    >
                      <p className="text-[14px] font-semibold text-ink group-hover:text-accent transition-colors">
                        {s.label}
                      </p>
                      <p className="text-[11px] text-muted mt-0.5">{s.sub}</p>
                    </button>
                  ))}
                </div>
              </div>
            </motion.div>
          )}

          {results.length > 0 && (
            <div className="space-y-3">
              {results.map((place, i) => (
                <PlaceCard key={`${place.name}-${i}`} place={place} index={i} region={region} />
              ))}
              {loading && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="py-4 text-center text-[12px] text-muted"
                >
                  <span className="inline-block w-1.5 h-1.5 bg-accent rounded-full animate-pulse mr-2" />
                  더 찾는 중...
                </motion.div>
              )}
            </div>
          )}
        </AnimatePresence>
      </main>

      <footer className="max-w-2xl mx-auto px-5 pb-10 text-center">
        <p className="text-[11px] text-muted leading-relaxed">
          AI가 현지 검색엔진을 기반으로 정리한 정보예요.<br />
          방문 전 영업시간 확인은 필수.
        </p>
      </footer>
    </div>
  );
}

function PlaceCard({ place, index, region }: { place: Place; index: number; region: string | null }) {
  const Icon = categoryIcons[place.category];
  const mapLinks = region === 'JP'
    ? [
        { label: 'Google Maps', url: `https://www.google.com/maps/search/${encodeURIComponent(place.name)}`, primary: true },
        { label: 'Tabelog', url: `https://tabelog.com/rstLst/?sw=${encodeURIComponent(place.name)}`, primary: false },
      ]
    : [
        { label: '네이버 지도', url: `https://map.naver.com/v5/search/${encodeURIComponent(place.name)}`, primary: true },
        { label: '카카오맵', url: `https://map.kakao.com/link/search/${encodeURIComponent(place.name)}`, primary: false },
      ];

  return (
    <motion.article
      layout
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ duration: 0.4, delay: index * 0.04, ease: [0.22, 1, 0.36, 1] }}
      className="bg-white border border-line rounded-2xl p-5 hover:border-muted transition-colors"
    >
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1.5">
            <span className="text-[10px] font-bold tracking-[0.15em] text-accent uppercase">
              {place.subCategory}
            </span>
            <span className="text-line">·</span>
            <div className="flex items-center gap-1 text-muted">
              <Star className="w-3 h-3 fill-amber-500 text-amber-500" />
              <span className="text-[11px] font-semibold">{place.rating?.toFixed(1) ?? '—'}</span>
            </div>
          </div>
          <h2 className="font-display text-[22px] leading-[1.1] text-ink tracking-tight">
            {place.name}
          </h2>
        </div>
        <div className="shrink-0 w-9 h-9 rounded-full bg-stone flex items-center justify-center">
          <Icon className="w-4 h-4 text-ink" strokeWidth={2.2} />
        </div>
      </div>

      <p className="text-[13.5px] text-ink/85 leading-relaxed mb-4">
        {place.description}
      </p>

      <div className="space-y-2.5 mb-4 pb-4 border-b border-line">
        <div className="flex gap-2.5">
          <span className="text-[10px] font-bold tracking-[0.15em] text-muted uppercase shrink-0 w-14 pt-0.5">
            인기비결
          </span>
          <p className="text-[13px] text-ink/85 leading-relaxed">{place.whyFamous}</p>
        </div>
        <div className="flex gap-2.5">
          <span className="text-[10px] font-bold tracking-[0.15em] text-muted uppercase shrink-0 w-14 pt-0.5">
            추천
          </span>
          <p className="text-[13px] text-ink leading-relaxed font-medium">{place.recommendation}</p>
        </div>
        {place.sourceHint && (
          <div className="flex gap-2.5">
            <span className="text-[10px] font-bold tracking-[0.15em] text-muted uppercase shrink-0 w-14 pt-0.5">
              출처
            </span>
            <p className="text-[11px] text-muted">{place.sourceHint}</p>
          </div>
        )}
      </div>

      <div className="flex gap-2">
        {mapLinks.map(link => (
          <a
            key={link.label}
            href={link.url}
            target="_blank"
            rel="noreferrer"
            className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-xl text-[12px] font-semibold transition-all ${
              link.primary
                ? 'bg-ink text-stone hover:bg-ink/90'
                : 'bg-stone text-ink border border-line hover:border-ink'
            }`}
          >
            {link.label}
            <ExternalLink className="w-3 h-3" strokeWidth={2.5} />
          </a>
        ))}
      </div>
    </motion.article>
  );
}
