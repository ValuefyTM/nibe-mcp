import numpy as np, sys
from PIL import Image, ImageFilter
from scipy import ndimage as ndi
im = Image.open("/home/claude/nibe-mcp/img/casa.jpg").convert("RGB"); a = np.asarray(im).astype(np.float32)/255
H,W,_ = a.shape; r,g,b = a[...,0],a[...,1],a[...,2]; lum = .3*r+.59*g+.11*b
yy,xx = np.mgrid[0:H,0:W]
# cer: albăstrui, închis, legat de marginea de sus / dreapta
cand = (b - r > .045) & (b/(r+.02) > 1.45) & (lum < .5) & (b > g*0.98)
cand = ndi.binary_closing(cand, iterations=2)
lab,n = ndi.label(cand); keep = set(np.unique(lab[6,:]))|set(np.unique(lab[:int(H*.8),-7]))|set(np.unique(lab[:int(H*.1),6])); keep.discard(0)
cer = np.isin(lab, list(keep)); 
# eticheta desenată în colțul din dreapta sus e pe cer
cer[int(H*.02):int(H*.18), int(W*.72):int(W*.985)] = True
cer = cer | (yy<7) | ((xx>W-8)&(yy<H*.6)); cer[int(H*.02):int(H*.18), int(W*.72):int(W*.985)] = True; cer &= ~((yy > H*.62) & (xx < W*.86)); cer &= ~(yy > H*.80)
cerm = np.asarray(Image.fromarray((cer*255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.6))).astype(np.float32)/255
# ferestre aprinse și becuri: cald și luminos
cald = (r > .62) & (r - b > .22) & (g > .38)
cald = ndi.binary_closing(cald, iterations=2)
zone = np.zeros((H,W),bool)
for x0,y0,x1,y1 in [(420,210,460,370),(608,300,688,366),(283,422,327,514),(436,444,470,522),(614,444,694,578),(146,420,174,556),(30,440,66,690),(60,140,134,280)]:
    zone[y0:y1,x0:x1] = True
bec = (r > .9) & (g > .6) & (yy > H*.78)
bec &= (xx > 300) | (yy > H*.93); bec = ndi.binary_dilation(bec, iterations=9)
sus = cald & zone; jos = bec
# balans: scoate tenta caldă (galben-portocaliu) de pe pereți
mx = a.max(2); mn = a.min(2); sat = (mx-mn)/(mx+1e-4)
portocaliu = (r >= g) & (g >= b*0.98) & ~((xx > 700) & (yy > 410)) & ~((yy > 640) & (xx > 470))
k = np.where(portocaliu, 0.82, 0.0)[...,None]
gri = lum[...,None]*np.array([1.0,1.0,1.03])
o = a*(1-k) + gri*k
# expunere de zi
o = 1 - (1-np.clip(o,0,1))**1.9
o = np.clip(o*1.04, 0, 1)
# pereții foarte luminoși: plafon ca să nu ardă
o = np.where(o > .86, .86 + (o-.86)*.5, o)
# geam stins: reflexie de cer, mai închis jos
t = ((yy % 9999)/H)[...,None]
geam = np.array([.30,.38,.47])*(1-t*.5)
gm = np.asarray(Image.fromarray((sus*255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.2))).astype(np.float32)[...,None]/255
o = o*(1-gm) + geam*gm
# becurile de grădină: se sting, rămâne peretele / pământul din jur
jm = np.asarray(Image.fromarray((jos*255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(4))).astype(np.float32)[...,None]/255
fundal = np.asarray(Image.fromarray((o*255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(9))).astype(np.float32)/255
lo = (.3*o[...,0]+.59*o[...,1]+.11*o[...,2])[...,None]; verde = (o[...,1] > o[...,0]*1.04)[...,None]; neutru = np.minimum(lo,.80)*np.array([1.,1.,1.02]); jm = jm*(~verde); o = o*(1-jm) + neutru*jm
# cer de zi
ty = (yy/H)[...,None]
cerzi = np.array([.36,.60,.88])*(1-ty*1.1) + np.array([.74,.86,.96])*(ty*1.1)
o = o*(1-cerm[...,None]) + np.clip(cerzi,0,1)*cerm[...,None]
Image.fromarray((np.clip(o,0,1)*255).astype(np.uint8)).save("zi.png"); Image.fromarray((np.clip(o,0,1)*255).astype(np.uint8)).save("/home/claude/nibe-mcp/img/casa-zi.jpg", quality=86)
Image.fromarray((cer*255).astype(np.uint8)).save("cer.png")
