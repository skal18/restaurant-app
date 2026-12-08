if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./service-worker.js', { updateViaCache: 'none' })
    .catch((error) => console.warn('アプリの起動設定を読み込めませんでした。', error));
}
