export function mountDashboard(key, onConnect) {
  const status = document.getElementById('dashboard-status');
  const controller = new AbortController();
  let port;
  const boardOrigin = 'https://task.imagesave.cn';
  // The board accepts its desktop client's protocol from an opaque parent.
  // The isolated relay passes credentials only to the board's exact HTTPS origin.
  const relay = `<!doctype html><html lang="zh-CN">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style>
    <iframe title="任务中心"></iframe>
    <script>
      const boardOrigin = ${JSON.stringify(boardOrigin)};
      const board = document.querySelector('iframe');
      const channel = new MessageChannel();
      let apiKey, requested = false;
      function authenticate() {
        if (!requested || !apiKey) return;
        board.contentWindow.postMessage({source:'aiwork-client',type:'auth-response',version:1,apiKey},boardOrigin);
        channel.port1.postMessage('board-connected');
      }
      channel.port1.onmessage = ({data}) => {
        if (typeof data !== 'string') return;
        apiKey = data;
        authenticate();
      };
      window.addEventListener('message', (event) => {
        const data = event.data;
        if (event.origin !== boardOrigin || event.source !== board.contentWindow ||
            data?.source !== 'task-dashboard' || data.type !== 'auth-request' || data.version !== 1) return;
        requested = true;
        authenticate();
      });
      window.parent.postMessage('dashboard-channel', ${JSON.stringify(location.origin)}, [channel.port2]);
      board.src = boardOrigin + '/';
    </script></html>`;
  const iframe = document.createElement('iframe');
  iframe.className = 'dashboard-frame';
  iframe.title = '任务看板';
  iframe.referrerPolicy = 'no-referrer';
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox');
  iframe.src = 'data:text/html;charset=utf-8,' + encodeURIComponent(relay);

  function close() {
    clearTimeout(timer);
    controller.abort();
    port?.close();
    iframe.remove();
  }
  const timer = setTimeout(() => {
    status.textContent = '任务看板连接较慢。可切回生图，再打开看板重试。';
    close();
    onConnect(false);
  }, 18000);

  window.addEventListener('message', (event) => {
    if (port || event.source !== iframe.contentWindow || event.origin !== 'null' ||
        event.data !== 'dashboard-channel' || event.ports.length !== 1) return;
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data !== 'board-connected') return;
      clearTimeout(timer);
      status.textContent = '';
      onConnect(true);
    };
    port.postMessage(key);
  }, { signal: controller.signal });
  document.getElementById('dashboard-frame-host').append(iframe);
  return close;
}
