/** Hands a file the API answered with to the browser's downloads. */
export function saveFile(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // Not at once: some browsers start reading the address after the click.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}
