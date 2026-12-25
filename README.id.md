# dsh-tool-guards

Plugin DeepSeek Harness dengan dua guard tool-call untuk kebiasaan agent yang membuang step dan merusak build.

**Guard EIP-55.** Agent sering menulis address Ethereum dengan casing salah (huruf kecil semua, atau checksum rusak). Setelah call `write`, `edit`, `apply_patch`, atau `str_replace_editor` yang sukses pada ekstensi file yang dikonfigurasi (default `.sol`), setiap address yang casing-nya bukan bentuk checksummed EIP-55 ditulis ulang di tempat, dan model menerima pemberitahuan berisi daftar `from -> to` supaya edit berikutnya memakai bentuk checksummed. Mode `deny` tersedia untuk audit ketat: call ditolak sebelum dispatch dengan koreksinya di alasan penolakan. Command bash yang target tulisnya file tercek (tujuan redirect, argumen `tee`, atau file `sed -i`) ditolak di kedua mode bila membawa address non-canonical, karena jalur itu melewati fs tools; bacaan yang hanya menyebut file tercek — mengompilasi `Token.sol 2>/dev/null`, piping ke `jq` — dan address yang hanya muncul sebagai segmen path dibiarkan.

**Guard sleep.** Agent memberi awalan `sleep N;` pada command bash padahal tidak ada yang perlu ditunggu, kebanyakan karena mencontoh call-nya sendiri sebelumnya. Guard ini menghapus sleep di awal dan langsung menjalankan sisanya — mengubah tunggu menjadi tunggu job background sungguhan bila sesi punya job yang berjalan — lalu memasang pengingat tepat setelah tool result: command berjalan tanpa sleep dan sukses, ini command berawalan sleep ke-N di sesi ini, jangan mencontoh awalannya. Mulai pelanggaran ketiga, call ditolak, supaya sleep berhenti muncul di history sebagai contoh yang sukses. Sleep di dalam loop polling tidak pernah disentuh. Sebuah section guidance di system prompt menyatakan aturannya secara persisten.

## Install

Di DSH web: **Plugins -> Add plugin**, tempel URL GitHub repo ini, **Install**, lalu **Enable now**. Tanpa build: plugin ini JavaScript polos.

## Konfigurasi

Default langsung bisa dipakai. Ubah lewat patch profile:

```yaml
- set:
    - id: tool-guards
      config:
        eip55:
          mode: repair        # repair | deny | off
          notify: true        # false membuat repair diam-diam (cek A/B)
          extensions: ['.sol']
          bashHeuristic: true
        sleep:
          mode: strip         # strip | deny | off
          maxStripSeconds: 30
          denyFromCount: 3
          convertToJobWait: true
          guidance: true
```

| Opsi | Default | Arti |
|---|---|---|
| `eip55.mode` | `repair` | `repair`: perbaiki setelah write mendarat lalu beri tahu. `deny`: tolak sebelum dispatch dengan koreksi. `off`: matikan. |
| `eip55.notify` | `true` | Beri tahu model address mana yang diperbaiki. `false` membuat repair diam-diam; ada untuk verifikasi A/B. |
| `eip55.extensions` | `['.sol']` | Ekstensi file yang write-nya dicek. |
| `eip55.bashHeuristic` | `true` | Tolak command bash yang menulis file berekstensi tercek dengan address non-canonical. |
| `sleep.mode` | `strip` | `strip`: hapus, jalankan, ingatkan, eskalasi ke deny. `deny`: tolak command berawalan sleep. `off`: matikan. |
| `sleep.maxStripSeconds` | `30` | Sleep di awal yang lebih lama dari ini ditolak, bukan dihapus. |
| `sleep.denyFromCount` | `3` | Nomor pelanggaran dalam satu sesi mulai dari mana command ditolak, bukan dihapus sleep-nya. |
| `sleep.convertToJobWait` | `true` | Bila ada job background berjalan, tunggu job itu (dibatasi durasi sleep) alih-alih tidur. |
| `sleep.guidance` | `true` | Daftarkan section guidance di system prompt. |

## Catatan perilaku

- Repair hanya mengubah casing; nilai address tidak pernah berubah. Deteksi address dibatasi supaya hash 32-byte tidak pernah terpotong menjadi address palsu.
- Penulisan repair lewat fs service dengan version guard, di bawah sandbox policy yang sama dengan yang dipakai mutasi tool pemanggil (mode sesi yang berlaku, termasuk Full Access, plus eskalasi yang sudah disetujui), dan mencatat versi file baru sebagai observasi execution pemanggil, supaya edit berikutnya tidak kena error stale-version.
- Bila write berjalan di execution host non-lokal, plugin tidak bisa menulis ulang file host itu; koreksinya dilaporkan untuk edit lanjutan.
- `sleep N || cmd` ditolak, tidak pernah dihapus sleep-nya: sisanya hanya berjalan bila sleep gagal, jadi menghapusnya mengubah semantik. Command yang isinya hanya sleep berjalan sebagai no-op.
- Command yang gagal setelah sleep dihapus tidak pernah di-retry otomatis (command non-idempotent tidak boleh berjalan dua kali); pengingat menyuruh model menjalankan ulang dengan tunggu eksplisit bila memang perlu.
- Strip menukar arguments yang di-dispatch di dalam wrapper `tools/execute`. Call yang ter-log tetap menampilkan command asli di UI; pengingat setelah tool result menjaga history yang dilihat model tetap jujur soal apa yang benar-benar berjalan.

## Verifikasi

- `node --test test/*.spec.mjs` — unit test: vektor Keccak-256, vektor spesifikasi EIP-55 (dicek silang dengan viem), batas deteksi address, parsing dan klasifikasi sleep, parser log eval.
- Integration test berjalan melawan komposisi DSH 0.3.0-rc.2 sungguhan (agent loop, fs, bash, dan jobs tools asli dengan model terskrip): repair + notify, repair diam-diam, divergensi edit-from-memory notified vs silent, mode deny, repair di bawah fs sandbox (sesi Full Access dan workspace-write berakar di direktori sesi), heuristik tulis bash (bacaan gaya compile dan direktori bernama address dibiarkan, penulisan heredoc ditolak), strip + eskalasi, penolakan `||` dan sleep besar, konversi job-wait, pengecualian loop polling, dan test komposisi Loader yang membuktikan config profile menggerakkan perilaku.
- Pilot recurrence dengan model imitasi tersimulasi (enam step bash berurutan): guard off 6/6 berawalan sleep; strip 1/6 tanpa step terbuang; deny 1/7 dengan satu step terbuang. Simulasinya memakai policy imitasi eksplisit; ukur route aslimu dengan live eval:

```bash
node eval/recurrence-eval.mjs --label strip --runs 3
node eval/recurrence-eval.mjs --label off --runs 3   # setelah guard sleep dimatikan
```

## Lisensi

MIT
