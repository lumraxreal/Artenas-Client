# Artenas Client

Artenas Network için geliştirilen Windows oyun başlatıcısı. Fabric mod desteği, Modrinth üzerinden mod arama ve oyun klasörlerine hızlı erişim sunar.

## İndir ve kur

[En son sürümü GitHub Releases sayfasından indir](https://github.com/lumraxreal/Artenas-Client/releases/latest). `Artenas-Client-...-Setup.exe` dosyasını çalıştırıp kurulum adımlarını izleyin.

## Özellikler

- Fabric profilleri ve ArteMod desteği (Minecraft 1.20.1)
- Modrinth üzerinden mod arama ve seçili oyun profiline mod yükleme
- Oyun klasörlerine tek tıkla erişim
- GitHub Releases üzerinden güncelleme kontrolü; yeni sürümler arka planda indirilir ve kurulum için yeniden başlatma seçeneği sunulur

## Windows'ta derleme

1. Node.js 22 kurun.
2. Proje klasöründe `npm ci` komutunu çalıştırın.
3. Windows kurulum dosyasını oluşturmak için `npm run build` komutunu çalıştırın.

## Yeni sürüm yayınlama

1. `package.json` ve `package-lock.json` içindeki sürüm numarasını güncelleyin.
2. Değişiklikleri GitHub'a gönderin ve aynı sürüm numarasıyla `vX.Y.Z` biçiminde bir etiket oluşturun.
3. GitHub Actions, Windows kurulum dosyasını oluşturup GitHub Releases sayfasında yayınlar.

Otomatik güncelleme için yeni NSIS kurulum dosyası ilk kez elle kurulmalıdır. Eski Inno Setup sürümlerinde otomatik güncelleme bulunmaz; güncel NSIS kurulumunu bir kez yükleyin.
