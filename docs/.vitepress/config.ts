import { defineConfig } from 'vitepress'

// VitePress 站点配置
// 文档：https://vitepress.dev/zh/config/
export default defineConfig({
  // GitHub Pages 项目站点，URL 为 https://mmmaye.github.io/Blog/
  // 因此 base 必须是 /Blog/，否则资源路径会 404
  base: '/Blog/',

  // 站点标题（显示在浏览器标签页与导航栏左侧）
  lang: 'zh-CN',
  title: 'MMMaYe 博客',
  description: '个人技术博客 · 记录学习与实践',

  // 关闭最后更新时间（基于 git 提交时间），页面不展示
  lastUpdated: false,

  // 清理输出目录，避免旧文件残留
  cleanUrls: true,

  // Markdown 标题层级提取范围
  markdown: {
    toc: {
      level: [2, 3]
    }
  },

  // 在 <head> 中注入脚本（同步执行，早于页面渲染，避免配色闪烁）：
  // 1) 首页提前标记 home-page，供导航栏配色适配
  // 2) 默认白天模式：用户从未手动切换过外观时，移除系统偏好带来的 dark
  head: [
    [
      'script',
      {},
      `
      (function() {
        var html = document.documentElement;
        var p = location.pathname;
        if (p === '/Blog/' || p === '/Blog' || p === '/Blog/index.html') {
          html.classList.add('home-page');
        }
        try {
          var saved = localStorage.getItem('vitepress-theme-appearance');
          if (saved === null || saved === 'auto') {
            html.classList.remove('dark');
          }
        } catch (e) {}
      })();
      `
    ]
  ],

  // 默认主题配置
  themeConfig: {
    // 启用暗/亮模式切换；默认跟随下方 appearance 设置（白天模式）
    darkMode: true,

    // 站点标题旁边的 Logo（可替换为 public/ 下的图片）
    logo: '/logo.svg',

    // 顶部导航栏
    nav: [
      { text: '首页', link: '/' },
      { text: '博客', link: '/第一篇' },
      { text: '关于', link: '/about' },
      {
        text: 'GitHub',
        link: 'https://github.com/MMMaYe/Blog'
      }
    ],

    // 侧边栏：支持多级嵌套，实现树状折叠分类
    sidebar: [
      {
        text: '后端技术',
        // 显示折叠/展开箭头；false 表示默认展开，可手动收起
        collapsed: false,
        // 一级分类下可以继续嵌套二级分类
        items: [
//           {
//             text: 'Java',
//             collapsed: false,
//             items: [
//               { text: '虚拟线程', link: '/后端技术/Java/虚拟线程的理解' },
//               { text: '垃圾收集算法详解', link: '/后端技术/Java/垃圾收集算法详解' }
//             ]
//           },
          {
            text: 'JVM',
            collapsed: false,
            items: [
              { text: 'JVM的基础理解', link: '/后端技术/JVM/JVM的基础理解' }
            ]
          },
//           {
//             text: '中间件',
//             collapsed: false,
//             items: [
//               { text: '消息中间件选型方案', link: '/中间件/消息中间件选型方案' }
//               ,{ text: '从 Redis 到 Tair', link: '/中间件/从Redis到Tair' }
//
//             ]
//           },
          {
            text: '数据库',
            collapsed: false,
            items: [
              { text: 'Mysql理解', link: '/数据库/Mysql理解' },
              { text: 'Mysql数据库锁', link: '/数据库/Mysql数据库锁' },
              { text: 'Mysql性能调优实践总结', link: '/数据库/Mysql性能调优实践总结' }
            ]
          }
//        ,
//            {
//              text: 'Spring',
//              items: [
//                { text: 'Spring Boot 原理', link: '/spring/boot' }
//              ]
//            }
        ]
      },
      {
        text: '并发编程',
        collapsed: false,
        items: [
          { text: '并发编程基础理解', link: '/并发编程/并发编程基础理解' },
          { text: 'Java多线程创建原理', link: '/并发编程/Java多线程创建原理' },
          { text: '线程安全问题和解决', link: '/并发编程/线程安全问题和解决' },
          { text: 'ReentrantLock原理分析', link: '/并发编程/ReentrantLock原理分析' },
//           { text: 'volatile 原理', link: '/并发编程/volatile原理' },
          { text: '线程池方方面面', link: '/并发编程/线程池方方面面' },
//           { text: 'JUC篇', link: '/并发编程/JUC篇' },
          { text: 'ConcurrentHashMap分析', link: '/并发编程/ConcurrentHashMap分析' }
        ]
      },
      {
        text: '问题排查总结',
        collapsed: false,
        items: [
          { text: '线上问题的一些梳理', link: '/问题排查总结/线上问题的一些梳理' }
        ]
      },
      {
        text: '难点总结',
        collapsed: false,
        items: [
          { text: 'T+1 异步合单优化', link: '/难点总结/T+1异步合单优化' }
        ]
      },
      {
        text: '项目',
        collapsed: false,
        items: [
          {
            text: 'DingRing',
            collapsed: false,
            items: [
                {
                    text: 'DingRing中的Agent设计',
                    link: '/DingRing记录/DingRing中的Agent设计'
                },
              {
                text: 'DingRing 的 DDD 实践 · 建模篇：从事件风暴到 COLA4.0 落地',
                link: '/DingRing记录/DingRing%20领域建模与%20COLA4.0%20分层落地实践'
              },
              {
                text: 'DingRing 的 DDD 实践 · 重构篇：让 DingRing 更 DDD（写作中）',
                link: '/DingRing记录/DingRing%20中的%20DDD（二）：让%20DingRing%20更%20DDD——一次领域模型重构'
              }
            ]
          }
        ]
      }
    ],

    // 右上角搜索（本地索引，无需外部服务）
    search: {
      provider: 'local',
      options: {
        translations: {
          button: {
            buttonText: '搜索文章',
            buttonAriaLabel: '搜索'
          },
          modal: {
            displayDetails: '显示详细列表',
            resetButtonTitle: '清除查询',
            noResultsText: '没有找到结果',
            footer: {
              selectText: '选择',
              navigateText: '切换',
              closeText: '关闭'
            }
          }
        }
      }
    },

    // 社交链接（显示在导航栏）
    socialLinks: [
      { icon: 'github', link: 'https://github.com/MMMaYe/Blog' }
    ],

    // 底部「上一篇 / 下一篇」导航
    outline: {
      level: [2, 3],
      label: '本页目录'
    },

    // 文档底部信息
    docFooter: {
      prev: '上一篇',
      next: '下一篇'
    },

    // 编辑链接（可选）
    editLink: {
      pattern: 'https://github.com/MMMaYe/Blog/edit/main/docs/:path',
      text: '在 GitHub 上编辑此页'
    },

    // 返回顶部按钮
    returnToTopLabel: '返回顶部',

    // 侧边栏折叠
    sidebarMenuLabel: '菜单',
    returnToPrevSiteLabel: '返回站点'
  }
})
