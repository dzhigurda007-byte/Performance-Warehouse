import { inventoryExcel, type InventoryLine } from '../core/inventoryExcel';

const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function files<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('pw-inventory', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('files', mode);
      const request = operation(transaction.objectStore('files'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? new Error('Не удалось открыть хранилище инвентаризаций'));
    });
  } finally {
    db.close();
  }
}

export async function saveInventoryFile(name: string, lines: InventoryLine[]) {
  const workbook = new Blob([new Uint8Array(inventoryExcel(lines))], { type: mimeType });
  await files('readwrite', (store) => store.add(workbook, name));
}

export async function exportInventoryFile(name: string) {
  const workbook: Blob | undefined = await files('readonly', (store) => store.get(name));
  if (!workbook) throw new Error('Файл инвентаризации отсутствует в браузере');
  const url = URL.createObjectURL(workbook);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
