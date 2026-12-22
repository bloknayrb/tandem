# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=1.26", "scipy>=1.11"]
# ///
"""Make the Console theme's sounds in public/chimes/console/.

    uv run scripts/chimes/console-synth.py public/chimes/console

Every sound is additive synthesis from the scores below: no recording is read
or included. Pitches are in Hz, times in ms, levels in dB. A developer tool: no
build step or CI job runs it. `shell/console-sounds.ts` plays the results.
"""
import numpy as np, wave, sys, os
from scipy.signal import butter, sosfilt
SR=44100
def db(x): return 10**(x/20)
class S:
    def __init__(s,ms): s.x=np.zeros(int(SR*ms/1000)); s.rng=np.random.default_rng(1701)
    def add(s,t,y):
        i=int(t*SR/1000); n=min(len(y),len(s.x)-i); s.x[i:i+n]+=y[:n]
    def env(s,n,a,r,slope=0):
        e=np.ones(n); na=max(1,int(a*SR/1000)); nr=max(1,int(r*SR/1000)); na=min(na,n//2); nr=min(nr,n//2)
        e[:na]=.5-.5*np.cos(np.pi*np.arange(na)/na); e[n-nr:]*=.5+.5*np.cos(np.pi*np.arange(nr)/nr)
        return e*db(slope*np.linspace(0,1,n))
    def tone(s,t0,t1,parts,a=2.5,r=4,slope=0,gain=0):
        n=int((t1-t0)*SR/1000); k=np.arange(n)/SR; y=np.zeros(n)
        for j,(f,l) in enumerate(parts): y+=db(l+gain)*np.sin(2*np.pi*f*k+j*1.3)
        s.add(t0,y*s.env(n,a,r,slope))
    def glide(s,pts,lvl=0,harm=()):
        """pts: (ms, Hz, dB) breakpoints of one swept oscillator."""
        t=np.array([p[0] for p in pts],float); n=int((t[-1]-t[0])*SR/1000); k=t[0]+np.arange(n)*1000/SR
        f=np.exp(np.interp(k,t,np.log([p[1] for p in pts]))); g=db(np.interp(k,t,[p[2] for p in pts])+lvl)
        ph=2*np.pi*np.cumsum(f)/SR; y=np.sin(ph)
        for m,l in harm: y=y+db(l)*np.sin(m*ph)
        s.add(t[0],y*g*s.env(n,1,1.5))
    def echo(s,ms,lvl):
        d=int(ms*SR/1000); y=s.x.copy(); y[d:]+=db(lvl)*s.x[:-d]; s.x=y

def key_low():
    s=S(120); s.tone(5,68,[(2049,0),(4097,-14)],a=5,r=6); return s
def key_mid():
    s=S(110); s.tone(5,46,[(3067,0),(4601,-4),(1534,-10),(6135,-14)],a=4,r=5); s.tone(44,86,[(3067,-20)]); return s
def key_high():
    s=S(110); s.tone(5,72,[(2829,0),(4811,-1),(6649,-10),(8631,-13)],a=4,r=4); return s
def key_soft():
    s=S(130); s.tone(4,34,[(1650,-4)],a=12,r=14); s.tone(18,100,[(2479,0)],a=16,r=6,slope=-4); s.tone(24,100,[(1650,-4)],a=12,r=6,slope=-4); return s
def tab():
    s=S(170); p=[(2497,0),(3846,-3)]; s.tone(5,54,p,slope=-1); s.tone(95,142,p,gain=-5,slope=-1); return s
def toggle():
    s=S(210); p=[(3110,0),(2070,-6.5)]
    s.tone(5,70,p,a=6,r=5,slope=-1.5); s.tone(120,186,p,a=6,r=5,slope=-1.5); return s
def panel_open():
    s=S(330)
    for a,b,p in [(35,62,[(10083,-27),(11967,-37)]),(58,90,[(4549,-26)]),(84,99,[(10083,-27)]),(86,118,[(1023,-25)]),(97,116,[(7418,-36)]),(113,125,[(4549,-26)]),
      (113,143,[(2509,-25)]),(119,146,[(10950,-31),(11100,-33)]),(139,163,[(1023,-25)]),(145,180,[(7574,-20),(6040,-27)]),(168,203,[(4043,-17)]),(170,186,[(2509,-26)]),(182,197,[(9572,-33)]),
      (196,220,[(7571,-21),(6040,-28)]),(199,219,[(511,-16)]),(219,238,[(5798,-17),(1254,-19),(8317,-24)]),(236,252,[(2280,-19),(5803,-20),(6315,-31)]),(251,266,[(5805,-16),(1254,-18)]),
      (264,285,[(1254,-18),(8317,-24)]),(284,299,[(2277,-19),(5803,-21)]),(306,331,[(2000,-23)])]: s.tone(a-30,b-30,p,a=3,r=4)
    return s
def scroll():
    s=S(590); p=[(3966,0),(2575,-1)]; q=[(3850,-1),(5947,-4)]
    s.tone(5,42,p); s.tone(63,109,p)
    for a,b,g in [(108,170,-1),(180,302,0),(315,437,-1),(450,565,-3)]: s.tone(a,b,q,a=6,r=8,gain=g)
    return s
def accept():
    s=S(790)
    o=65; body=[(2725,-11),(4845,-12),(3330,-17),(2870,-14)]
    s.tone(72-o,128-o,body); s.tone(128-o,166-o,[(2115,-8),(1815,-15),(2790,-15),(1735,-16)])
    s.tone(205-o,240-o,[(2720,-13),(2870,-19)],a=20); s.tone(236-o,266-o,[(3328,-11),(2720,-15),(4835,-16),(2870,-18)]); s.tone(262-o,316-o,body)
    s.tone(314-o,628-o,[(3328,-7),(2798,-18),(3407,-19),(2724,-22)],a=4,r=8)
    s.tone(626-o,816-o,[(2119,1)],a=14,r=6,slope=-6); s.tone(626-o,816-o,[(1967,-13),(2724,-12.5),(2270,-17),(2875,-20)],a=12,r=6); return s
def saved():
    s=S(660); o=20; hi=[(7275,-17),(1816,-34)]
    s.tone(28-o,92-o,[(3428,-9),(1713,-13),(5141,-13),(6856,-26)],r=8); s.tone(88-o,130-o,[(3428,-29),(5141,-34)],r=30)
    for a,b in [(191,224),(307,341),(419,449),(543,573)]: s.tone(a-o,b-o,hi)
    s.tone(449-o,474-o,[(883,-9)]); s.tone(471-o,498-o,[(1357,-6)]); s.tone(478-o,518-o,[(5243,-8)],a=12,r=8); s.tone(496-o,551-o,[(802,-9)],r=8)
    s.tone(555-o,592-o,[(2622,-16)],a=26,r=3); s.tone(588-o,648-o,[(2622,-6)],a=8); return s
def dismiss():
    s=S(590); hi=[(1279,-1),(1176,-6.5)]; lo=[(854,-5),(780,-10)]
    s.tone(5,128,hi,a=14,r=12,gain=-3); s.tone(170,262,hi,a=12,r=8); s.tone(258,560,lo,a=6,r=10); return s
def error():
    s=S(650); s.tone(6,58,[(2645,-1),(2572,-14),(3088,-12)],a=8,r=8)
    s.tone(58,118,[(800,-4),(2002,-11),(1900,-14),(1802,-15)],a=22,r=10)
    for a,b in [(120,247),(247,369),(369,491),(491,622)]: s.tone(a,b,[(601,-3.5),(1503,-10),(1429,-13.5),(1352,-14.5),(679,-20),(522,-21)],a=32,r=12)
    return s
def chirp():
    s=S(560); o=20
    # tick
    s.glide([(27-o,6600,-26),(28.5-o,6300,-18),(30-o,6420,-15),(31.5-o,5700,-18),(33-o,5300,-24)])
    s.glide([(27.5-o,8100,-22),(29.5-o,7750,-10),(31-o,7900,-10),(32.5-o,7250,-13),(35-o,7050,-28)])
    s.tone(35-o,78-o,[(5480,-39),(7036,-40)],slope=-6)
    def body(d,g,hf):
        s.glide([(87.5+d,4000,-26),(89.5+d,3811,-15),(91+d,3704,-12),(92.5+d,3671,-18),(95+d,3600,-32)],g)
        s.glide([(96.5+d,4900,-28),(98.5+d,4600,-20),(100+d,4414,-16),(101.5+d,4156,-13),(103+d,4048,-11),(104.4+d,3887,-10),(105.9+d,3736,-10),(107.4+d,3704,-12),(109.5+d,3690,-26)],g)
        if hf: s.glide([(107.8+d,8096,-22),(109+d,9000,-12),(110.4+d,9180,-11),(112+d,9087,-14),(114+d,8900,-28)],g)
        s.glide([(116.5+d,3900,-28),(118+d,3822,-20),(119.4+d,3801,-12),(120.9+d,3682,-12),(122.4+d,3640,-19),(124+d,3520,-24),(127+d,3560,-34)],g)
    body(-o,0,True)
    # second syllable, a fourth of an octave up
    s.glide([(168-o,5071,-28),(169.5-o,4683,-16),(171-o,4640,-19),(174-o,4600,-30)])
    s.glide([(172-o,7967,-26),(174-o,9000,-17),(175.5-o,9130,-13),(177-o,9324,-14),(179-o,9200,-28)]); s.glide([(174-o,8506,-23),(177-o,8161,-13),(179-o,7989,-26)])
    s.glide([(178-o,5300,-25),(180-o,5039,-16),(181.5-o,4770,-9),(182.9-o,4640,-10),(184.4-o,4640,-19),(187-o,4650,-32)])
    s.glide([(190.5-o,4900,-34),(192-o,4840,-25),(193.4-o,4683,-24),(196-o,4600,-36)])
    s.glide([(198.5-o,5400,-26),(200-o,5200,-17),(202.4-o,4759,-15),(204-o,4680,-20),(207-o,4600,-30)])
    s.x[int(.34*SR):]=0
    y=s.x.copy(); s.x=np.zeros_like(y); body(-o,0,False); b=s.x; s.x=y
    for ms,l in [(107.5,-7),(119.5,-9),(196,-15),(204,-13)]:
        d=int(ms*SR/1000); s.x[d:]+=db(l)*b[:-d]
    return s
def send():
    s=S(320); lo=(1145,0); hi=(2749,-3)
    for a,b,p in [(5,50,[lo]),(52,90,[(1148,-1),(2749,-16)]),(90,112,[lo,(2770,-10)]),(116,150,[hi]),(149,179,[(2749,-4)]),(180,212,[(2749,-6)]),(213,248,[(2749,-9)]),(248,280,[(2749,-13)])]: s.tone(a,b,p,a=11,r=12)
    return s
def receive():
    s=S(300); 
    for a,b,p in [(5,38,[(2749,-13)]),(38,70,[(2745,-10)]),(70,100,[(2741,-9)]),(98,132,[(1142,-1)]),(132,164,[(1142,0)]),(164,196,[(1142,-1)]),(196,226,[(1140,-3)]),(226,256,[(1136,-12)])]: s.tone(a,b,p,a=11,r=12)
    return s
def message():
    s=S(290); p=[(2857,0),(4859,0),(6717,-9),(8718,-9)]
    for a,b in [(5,72),(94,160),(192,257)]: s.tone(a,b,p,a=3,r=4)
    return s
def chime():
    s=S(600); o=460; T=lambda t0,t1,p,**k: s.tone(t0-o,t1-o,p,**k)
    T(465,496,[(7205,-11),(7278,-11),(5772,-24)]); T(526,558,[(1936,-12)]); T(530,558,[(7700,-19),(7750,-19)])
    T(600,664,[(7725,-1)],a=8); T(642,690,[(1935,-11)],a=10); T(662,692,[(7725,-9)]); T(666,718,[(4830,-4)]); T(688,716,[(3850,-9)]); T(748,802,[(1291,-10)],a=8,r=10); T(784,808,[(5151,-12)])
    T(866,948,[(5151,0)],a=8,r=8); T(866,948,[(12866,-13)]); T(944,1006,[(1291,-7)],a=10); T(954,1008,[(5151,-1)],a=6,r=5); s.echo(37,-26); return s
def hail():
    s=S(560)
    for i in range(9):
        t=5+i*48.7; g=-3 if i==0 else 0
        s.glide([(t,592,-16),(t+8,574,-5),(t+20,566,0),(t+32,568,-1),(t+42,580,-6),(t+50,608,-16)],g,harm=[(5.02,-8),(4.02,-9.5),(7.02,-12),(3,-15),(2,-17)])
    y=s.x.copy()
    for d,l in [(31,-22),(57,-24),(83,-27)]: k=int(d*SR/1000); s.x[k:]+=db(l)*y[:-k]
    return s
def working():
    s=S(575)
    for i in range(7): s.tone(3+i*64.5,53+i*64.5,[(801,-11),(2000,-22)],a=24,r=24)
    s.tone(418,500,[(1899,0),(1992,-6),(2098,-9)],a=28,r=24); s.tone(436,552,[(2396,-4),(2497,-10),(800,-11),(5294,-14)],a=50,r=14); return s
def warning():
    s=S(440); A=[(4735,0),(592,-4),(4142,-6),(1183,-10)]; B=[(6685,-1),(836,-4),(5850,-6),(1672,-11)]
    for i in range(10): s.tone(5+i*41.5,48+i*41.5,B if i%2 else A,a=4,r=5)
    return s
def red_alert():
    s=S(3850); per=1926; n=int(.9*SR); k=np.arange(n)/SR
    T=np.array([0,.1,.2,.3,.4,.475,.55,.625,.7,.775,.85,.9]); F=np.array([375,455,530,596,683,730,760,802,836,858,882,890])
    ph=2*np.pi*np.cumsum(np.interp(k,T,F))/SR; f=np.interp(k,T,F); y=np.zeros(n)
    amp=np.interp(k,[0,.05,.15,.3,.5,.62,.75,.85,.9],[0,.35,.5,.7,1,1,.6,.25,0])
    for h in range(1,9):
        g=f*h; res=np.exp(-(np.log2(g/1560)/.42)**2)+.16*np.exp(-(np.log2(g/2450)/.5)**2)+.13*np.exp(-(np.log2(g/520)/.45)**2)+.02
        y+=res*np.sin(h*ph+h*h*.7)
    y*=amp
    for c in range(2): s.add(20+c*per,y)
    x=s.x.copy()
    for ms,l in [(51,-9),(113,-17),(171,-22)]: d=int(ms*SR/1000); s.x[d:]+=db(l)*x[:-d]
    return s
def activate():
    s=S(860); T=lambda t0,t1,p,**k: s.tone(t0-35,t1-35,p,**k)
    T(42,66,[(3064,-11)]); T(150,232,[(2653,-3)],r=8); T(226,242,[(2434,-5),(2319,-17)]); T(240,288,[(811,-8)]); T(285,302,[(5290,-5),(2602,-16)]); T(301,320,[(1368,-5),(1585,-12)])
    T(317,331,[(833,-12),(1573,-16)]); T(330,361,[(5299,-6),(811,-9)]); T(359,376,[(1370,-6),(1587,-13),(5919,-15)]); T(375,391,[(815,-9),(5300,-14)]); T(388,453,[(5308,-1),(806,-6)],r=7)
    for a in range(450,780,33): T(a,a+38,[(1868 if (a//33)%2 else 1916,-14),(1980,-18),(3752,-18)],a=12,r=12)
    T(750,783,[(3066,-4),(4728,-17)]); T(796,860,[(2645,0)],r=8); return s
#        fn, title-less target loudness (dB rel. to the set)
SET={'key-low':(key_low,-8),'key-mid':(key_mid,-8),'key-high':(key_high,-8),'key-soft':(key_soft,-8),'tab':(tab,-7),'toggle':(toggle,-6),'panel-open':(panel_open,-4),'scroll':(scroll,-9),
 'accept':(accept,-2),'saved':(saved,-3),'dismiss':(dismiss,-2),'error':(error,0),'chirp':(chirp,-1),'send':(send,-3),'receive':(receive,-3),'message':(message,-3),'chime':(chime,-2),'hail':(hail,-1),
 'working':(working,-6),'warning':(warning,-2),'red-alert':(red_alert,1),'activate':(activate,-2)}
def aw(x):
    X=np.fft.rfft(x); f=np.fft.rfftfreq(len(x),1/SR)+1e-9
    R=12194**2*f**4/((f**2+20.6**2)*np.sqrt((f**2+107.7**2)*(f**2+737.9**2))*(f**2+12194**2)); return np.fft.irfft(X*R*1.2589,len(x))
def render(name):
    fn,lv=SET[name]; x=fn().x; a=aw(np.pad(x,2000)); w=int(.06*SR); r=np.sqrt(np.convolve(a*a,np.ones(w)/w,'same').max())
    x=x*db(-17+lv)/r; p=abs(x).max(); 
    if p>.89: x*=.89/p
    return x,p
if __name__=='__main__':
    out=sys.argv[1]; os.makedirs(out,exist_ok=True)
    for n in SET:
        x,p=render(n)
        with wave.open(f'{out}/{n}.wav','wb') as f: f.setnchannels(1); f.setsampwidth(2); f.setframerate(SR); f.writeframes((x*32767).astype('<i2').tobytes())
        print(f'{n:11} {len(x)/SR*1000:5.0f} ms peak {p:.2f}{" CAPPED" if p>.89 else ""}')
