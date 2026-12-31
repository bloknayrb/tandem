"""Makes the pictures beside this file: `python3 -I make.py .` (Pillow 13).

The color profile holds the time it was made, so two files differ there each time.
"""

import sys

from PIL import Image, ImageCms, PngImagePlugin

out = sys.argv[1]
gray = Image.radial_gradient("L").resize((64, 48))
rgb = Image.merge("RGB", (gray, gray.transpose(0), gray.transpose(1)))
profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()

# A maker and a place, as a phone writes them.
exif = Image.Exif()
exif[0x010F] = "SECRETCAM"
exif[0x8825] = {1: "N", 2: (40.0, 30.0, 20.0)}
rgb.save(f"{out}/photo.jpg", exif=exif, comment=b"SECRETCOMMENT", icc_profile=profile)
rgb.save(f"{out}/progressive.jpg", progressive=True, exif=exif)
rgb.convert("CMYK").save(f"{out}/cmyk.jpg")

turned = Image.Exif()
turned[0x0112] = 6
rgb.save(f"{out}/turned.jpg", exif=turned)

text = PngImagePlugin.PngInfo()
text.add_text("Author", "SECRETNAME")
text.add_itxt("XML:com.adobe.xmp", "SECRETXMP")
rgb.save(f"{out}/tagged.png", pnginfo=text, exif=exif, icc_profile=profile, dpi=(300, 300))
rgb.save(f"{out}/animated.png", save_all=True, append_images=[rgb.transpose(0)])
