self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = { title: 'KITAAB Admin Alert', body: 'System notification', url: '/admin/dashboard.html', tag: 'kitaab-admin-alert' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    try {
      const t = event.data ? event.data.text() : '';
      if (t) data.body = t;
    } catch {}
  }

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/admin/brand_logo.png',
      badge: '/admin/brand_logo.png',
      tag: data.tag || 'kitaab-admin-alert',
      data: { url: data.url || '/admin/dashboard.html' },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/admin/dashboard.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.focus();
          return;
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
