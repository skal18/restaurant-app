const restaurantValidation = (() => {
  let nextErrorId = 0;
  const dateMessage = '訪問日は西暦0001年1月1日〜9999年12月31日の有効な日付を入力してください。';

  function tabelogError(field, { allowLegacy = false, maxLength = Infinity } = {}) {
    const value = field.value.trim();
    if (!value) return field.required ? '食べログの店舗ページのURLを入力してください。' : '';
    if (value.length > maxLength) {
      return 'URLは' + maxLength + '文字以内で入力してください。';
    }
    if (allowLegacy) return '';
    if (field.validity.typeMismatch || !tabelogShopKey(value)) {
      return 'http:// または https:// で始まる食べログの店舗ページのURLを入力してください。';
    }
    return '';
  }

  function fieldError(field) {
    const { validity, type, min, max, step } = field;
    if (validity.valueMissing && type === 'url') return '食べログの店舗ページのURLを入力してください。';
    if (type === 'date' && !validity.valid) return dateMessage;
    if (validity.badInput) return '数値を入力してください。';
    if (validity.rangeUnderflow || validity.rangeOverflow) {
      return min && max ? min + '〜' + max + 'の範囲で入力してください。'
        : min ? min + '以上で入力してください。' : max + '以下で入力してください。';
    }
    const decimals = { '1': 0, '0.1': 1, '0.01': 2 }[step];
    // Native step validation tolerates tiny rounding errors that PostgreSQL rejects.
    const number = field.valueAsNumber;
    const extraDecimals = type === 'number' && field.value !== '' && decimals !== undefined
      && number !== Number(number.toFixed(decimals));
    if (validity.stepMismatch || extraDecimals) {
      if (step === '0.01') return '小数第2位までで入力してください。';
      if (step === '0.1') return '小数第1位までで入力してください。';
      return '小数を含まない整数で入力してください。';
    }
    if (validity.tooLong) return field.maxLength + '文字以内で入力してください。';
    return validity.valid ? '' : '入力内容を確認してください。';
  }

  function attach(form, { locked = () => false, rules = () => new Map(), showEmptyError = () => false } = {}) {
    const submit = form.querySelector('button[type="submit"]');
    const descriptions = new Map();
    const touched = new Set();
    let incomplete = null;

    function show(field, message) {
      let error = descriptions.get(field);
      if (message && !error) {
        error = document.createElement('span');
        error.id = 'input-error-' + ++nextErrorId;
        error.className = 'field-validation-error';
        error.setAttribute('aria-live', 'polite');
        field.after(error);
        descriptions.set(field, error);
      }
      if (!error) return;
      const ids = (field.getAttribute('aria-describedby') ?? '').split(/\s+/)
        .filter((id) => id && id !== error.id);
      if (message) ids.push(error.id);
      if (ids.length) field.setAttribute('aria-describedby', ids.join(' '));
      else field.removeAttribute('aria-describedby');
      if (message) field.setAttribute('aria-invalid', 'true');
      else field.removeAttribute('aria-invalid');
      if (error.textContent !== message) error.textContent = message;
    }

    function refresh(final = false) {
      const custom = rules();
      let firstInvalid;
      for (const field of form.elements) {
        const enabled = field.willValidate && !field.matches('button');
        const message = enabled ? custom.get(field) ?? fieldError(field) : '';
        if (message) firstInvalid ??= field;
        const quiet = message && !final && (field === incomplete
          || (field.value === '' && !field.validity.badInput && !touched.has(field) && !showEmptyError(field, touched)));
        show(field, quiet ? '' : message);
      }
      submit.disabled = Boolean(firstInvalid) || locked();
      return firstInvalid;
    }

    const onInput = (event) => {
      const field = event.target;
      touched.add(field);
      // A number control can report badInput while a sign or decimal point is being typed.
      incomplete = field.type === 'number' && field.validity.badInput
        && (event.isComposing || ['.', '-', '+'].includes(event.data)) ? field : null;
      refresh();
    };
    form.addEventListener('input', onInput);
    form.addEventListener('change', onInput);
    form.addEventListener('focusout', (event) => {
      if (event.target === incomplete) {
        incomplete = null;
        refresh();
      }
    });

    return {
      refresh,
      reset() {
        incomplete = null;
        touched.clear();
        refresh();
      },
      validate() {
        const invalid = refresh(true);
        if (!invalid) return true;
        for (let parent = invalid.parentElement; parent && parent !== form; parent = parent.parentElement) {
          if (parent.tagName === 'DETAILS') parent.open = true;
        }
        invalid.focus();
        return false;
      },
    };
  }

  return { attach, tabelogError };
})();
