import { createRouter, createWebHistory } from 'vue-router'
import routes from './routes'

const router = createRouter({
  // 子路径部署 (GitHub Pages 项目站点) 时 BASE_URL 为 /hoyo-files/, 必须传入,
  // 否则深层路由刷新会丢失前缀 (Peruere 镜像站踩过的坑)
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
})

export default router
