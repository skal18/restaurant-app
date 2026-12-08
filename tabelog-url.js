function tabelogShopKey(value) {
  return typeof value === 'string'
    ? value.trim().match(/^https?:\/\/(?:(?:www|s)\.)?tabelog\.com\/(?:[a-z]{2}\/)?[a-z]+\/a[0-9]+\/a[0-9]+\/([0-9]+)(?:[/?#]|$)/i)?.[1]
    : undefined;
}
