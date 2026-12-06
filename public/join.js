'use strict';
// Home page: accept a pasted code, a full join link, or ?code=XXXXX
function cleanCode(v) {
  const m = String(v).trim().match(/([A-Za-z0-9]{4,8})\/?$/);
  return m ? m[1].toUpperCase() : '';
}
$('#f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = cleanCode($('#code').value);
  if (!code) { $('#msg').textContent = 'Type the code shown on the screen.'; return; }
  try {
    await api('GET', '/api/events/' + encodeURIComponent(code) + '/public');
    location.href = '/j/' + code;
  } catch (err) {
    $('#msg').textContent = err.status === 404 ? 'No event with that code. Check it and try again.' : err.message;
  }
});
const pre = new URLSearchParams(location.search).get('code');
if (pre) { $('#code').value = pre; $('#f').requestSubmit(); }
