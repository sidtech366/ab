# Automation Suite (Android WebView + Floating Dashboard)

एक Kotlin WebView रैपर ऐप। हर पेज पर एक ड्रैग होने वाला डार्क-नेवी/गोल्ड डैशबोर्ड अपने-आप इंजेक्ट होता है।
यह लोकल HTML डेमो और अपने वेब प्रोजेक्ट टेस्ट करने के लिए है।

> **सैंडबॉक्स:** ओवरले होस्ट पेज से कुछ नहीं पढ़ता और कुछ क्लिक नहीं करता। राउंड, नतीजे और बैलेंस
> सब वर्चुअल हैं और लोकल रैंडम जनरेटर से बनते हैं।

## APK कैसे मिलेगा
1. `main` पर कोई भी बदलाव पुश करें (या Actions → *Build APK* → *Run workflow*)।
2. सीधा डाउनलोड लिंक (हर बिल्ड पर अपडेट होता है):
   https://github.com/sidtech366/ab/releases/latest/download/AutomationSuite.apk

## स्ट्रक्चर
```
.github/workflows/build-apk.yml   # हर पुश पर APK
app/src/main/java/.../MainActivity.kt
app/src/main/res/layout/activity_main.xml
app/src/main/assets/overlay.css   # पैनल की स्टाइल (.as- prefix)
app/src/main/assets/overlay.js    # मॉड्यूलर लॉजिक
app/src/main/assets/demo.html     # डिफ़ॉल्ट पेज
```

## overlay.js मॉड्यूल
| मॉड्यूल | काम |
|---|---|
| `Config` | पेआउट, localStorage keys |
| `Store` | सेटिंग्स / पोज़िशन सेव |
| `SimSource` | पीरियड, काउंटडाउन, रैंडम नतीजा |
| `Strategies` | B/S चुनने के नियम – नया नियम जोड़ने के लिए एक entry जोड़ें |
| `Engine` | वर्चुअल स्टेक, लेवल, P/L, टारगेट-स्टॉप |
| `Calc` | 2X/3X मार्टिंगेल रिस्क टेबल |
| `UI` | कार्ड, मोडल, ड्रैग, मिनिमाइज़, टोस्ट |

अपने डेमो पेज का राउंड इंजन जोड़ना हो तो पेज से कॉल करें:
```js
ASOverlay.setSource({ period, secondsLeft, start(sec){}, setRoundSec(sec){}, onTick(){}, onResult(){} });
// अपने इंजन से: src.onTick(secondsLeft, period); src.onResult({period, num, size:'B'|'S'});
```

## टॉप बार
`‹` Back · `↻` Reload · `🌐` URL बदलें (आख़िरी URL याद रहता है) · `▣` पैनल Show/Hide
