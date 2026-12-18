// A child may exit while its descendants hold the output descriptors open.
// Once the leader exits, its PID no longer proves group ownership. Close only
// our pipe endpoints, report an uncertain outcome and retain the scratch area.
export function waitForOwnedClose(child, graceMs = 2000) {
  return new Promise(resolve => {
    let timer;
    child.once('error', () => resolve(1));
    child.once('exit', () => {
      timer = setTimeout(() => {
        resolve(null);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, graceMs);
    });
    child.once('close', status => {
      clearTimeout(timer);
      resolve(status ?? 1);
    });
  });
}
