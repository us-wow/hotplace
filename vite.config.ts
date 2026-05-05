import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // 로컬 개발 시 /api/* 요청을 Vercel CLI(`vercel dev`)나
  // 별도 프록시 서버로 보냄. 운영에서는 Vercel이 자동 라우팅.
});
