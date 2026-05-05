# hotspot v2

어디든 현지처럼. 한국이면 네이버, 일본이면 타베로그 기반 핫플 검색.

## v1과 비교 (개선점)

| 항목 | v1 | v2 |
|------|----|----|
| API 키 | **클라이언트 노출** ⚠️ | 서버 프록시 (안전) |
| 모델 | gemini-3-flash-preview (불안정) | gemini-2.5-flash (안정) |
| 검색 소스 | 일괄 Google Search | 지역별 가중 (KR=네이버, JP=Tabelog) |
| 캐시 | 메모리 (새로고침 시 소실) | localStorage 24시간 |
| 위치 검색 | 좌표 그대로 전달 | 역지오코딩 → 지역명 |
| 에러 처리 | console.error만 | UI에 명시 |
| 의존성 | Firebase·Express 등 19개 | 6개 (런타임) |
| Rate limit | 없음 | IP당 분당 30회 |

## 디렉토리

```
hotspot/
├── api/
│   └── search.ts          # Vercel Edge Function (Gemini 프록시)
├── src/
│   ├── App.tsx            # 메인 컴포넌트
│   ├── main.tsx
│   └── index.css          # 디자인 토큰
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
├── vercel.json            # Vercel 라우팅 설정
└── .env.example
```

## 배포 (5분 안에)

### 1. Gemini API 키 발급
1. https://aistudio.google.com/apikey 접속
2. **Create API key** 클릭
3. 발급된 키 복사 (무료 한도 넉넉함)

### 2. GitHub에 올리기
```bash
git init
git add .
git commit -m "init"
gh repo create hotspot --public --source=. --push
```
(GitHub CLI 없으면 GitHub 웹에서 새 repo 만들고 push)

### 3. Vercel 배포
1. https://vercel.com 로그인 (GitHub 연동)
2. **Add New Project** → 방금 올린 repo 선택
3. **Environment Variables**에 `GEMINI_API_KEY` 추가 → 1단계 키 붙여넣기
4. **Deploy** 클릭
5. 1~2분 후 `https://hotspot-{대표님계정}.vercel.app` 접속 가능

### 4. 로컬 개발 (선택)
```bash
npm install
npm i -g vercel
vercel link            # 처음 한 번
vercel env pull        # .env.local 자동 생성
vercel dev             # localhost:3000 (API 함수도 같이 돔)
```

## 핵심 보안 포인트

- `GEMINI_API_KEY`는 **Vercel 서버 환경변수에만 존재**, 클라이언트 번들에 포함되지 않음
- 클라이언트는 `/api/search`만 호출 → 서버가 Gemini로 위임
- Rate limit 30/분은 abuse 방지용 (필요 시 `api/search.ts`에서 조정)

## 비용

- **Vercel:** Hobby 플랜 무료 (월 100GB 대역폭, Edge Function 100만 호출)
- **Gemini API:** 무료 한도 RPM 15, 일 1,500회 (gemini-2.5-flash)

개인 사용 / 소규모 배포는 사실상 무료.

## 차별 포인트 (v1 대비)

1. **지역 자동 감지** — "시부야" 입력 → 일본 모드 활성, Tabelog 가중
2. **출처 표시** — 카드마다 "Tabelog 4.0+" 같은 출처 힌트 노출
3. **세리프 디스플레이 폰트** — 토스 클론에서 벗어난 시각적 정체성 (Fraunces)
4. **단일 액센트 컬러** — 테라코타(#D14B2F) 하나만 사용해 절제된 인상

## 확장 아이디어

- [ ] v3: 동남아 (방콕/다낭/발리) — Foursquare/Wongnai 기반
- [ ] 즐겨찾기 (localStorage)
- [ ] 검색 결과 공유 링크 (URL 파라미터)
- [ ] PWA 변환 (홈화면 추가)
- [ ] 출처 URL 클릭 시 원본 리뷰로 이동
