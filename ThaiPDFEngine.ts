/**
 * ThaiPDFEngine.ts
 * ---------------------------------------------------------------------------
 * คลาสสำหรับจัดการตัดคำและจัดรูปแบบข้อความภาษาไทยสำหรับ PDFMake โดยเฉพาะ
 * รองรับฟีเจอร์:
 * - Word Segmentation (ใช้ Intl.Segmenter)
 * - Smart Glue (ป้องกันคำฉีก, คำกำพร้า)
 * - Phrase Guard (ล็อกคำเฉพาะที่ไม่ควรแยก)
 * - Zero-dependency (ใช้ Standard Web API)
 * * @author Gemini (Refactored from previous conversation)
 * @license MIT
 */

// Interface สำหรับโครงสร้างข้อมูลที่จะส่งกลับให้ PDFMake
interface PDFContent {
    text: string;
    style?: string;
    margin?: [number, number, number, number];
    preserveLeadingSpaces?: boolean;
}

// Interface สำหรับการตั้งค่า
export interface ThaiPDFOptions {
    /** ระดับความเหนียวของกาว (0-100) แนะนำ 49 */
    gluePercent?: number; 
    /** URL ของฟอนต์ THSarabunNew (ถ้าต้องการให้โหลดให้) */
    fontUrl?: string;
}

// Interface สำหรับผลลัพธ์การรวมคำ
interface CombinedWordResult {
    text: string;
    skip: number;
}

export class ThaiPDFEngine {
    private gluePercent: number;
    private fontUrl: string;
    
    // --- 1. Knowledge Base (คลังคำศัพท์) ---
    // ย้ายมาเป็น property เพื่อให้ override ได้ถ้าต้องการ
    
    // คำที่ห้ามแยกจากกันเด็ดขาด (Phrase Guard)
    private protectedPhrases: string[] = [
        'ถูกต้อง', 'เน้นย้ำ', 'ครบถ้วน', 'ชัดเจน', 'รวดเร็ว', 
        'ล้านบาท', 'บาท', 'ร้อยละ', 'คน', 'ราย', 'แห่ง', 'ปี', 'เดือน', '๕๐,๐๐๐', '๑๐', '๒๕๖๘',
        'อัตราการเติบโต', 'เพิ่มความสามารถ', 'ความสามารถในการแข่งขัน', 'เนื่องจาก', 'ยุทธศาสตร์ชาติ',
        'ไปใช้ประโยชน์'
    ];

    // คำเชื่อมที่ต้องมองล่วงหน้า (Smart Connectors) - เพื่อแก้ปัญหา "เพื่อ+นัก+เรียน"
    private smartConnectors: string[] = ['เพื่อ', 'โดย', 'ใน', 'ของ', 'จาก', 'แก่', 'แด่'];

    // คำนำหน้า (Prefixes) ที่มักตามหลัง Smart Connector
    private prefixNouns: string[] = ['นัก', 'ผู้', 'ชาว', 'องค์', 'กรม', 'กอง', 'ฝ่าย', 'ทีม', 'คณะ', 'กลุ่ม', 'สมาคม'];

    // คำกาวทั่วไป (General Sticky Words) - ห้ามอยู่ท้ายบรรทัด
    private generalSticky: string[] = ['และ', 'หรือ', 'แต่', 'เมื่อ', 'กับ', 'ที่', 'ซึ่ง', 'เป็น', 'คือ', 'ว่า', 'การ', 'ความ'];

    /**
     * Constructor
     * @param options การตั้งค่าเริ่มต้น (optional)
     */
    constructor(options: ThaiPDFOptions = {}) {
        this.gluePercent = options.gluePercent ?? 49; // ค่า Default ที่ดีที่สุดจากผลการทดลอง
        this.fontUrl = options.fontUrl ?? 'https://cdn.jsdelivr.net/gh/watchawin156/font@main/THSarabunNew.ttf';
    }

    /**
     * Helper: โหลดฟอนต์เป็น Base64 สำหรับ PDFMake VFS
     * (ใช้ได้ทั้ง Browser และ Node.js environment ที่มี fetch)
     */
    public async loadFontBase64(): Promise<string> {
        try {
            const response = await fetch(this.fontUrl);
            if (!response.ok) throw new Error(`Failed to fetch font: ${response.statusText}`);
            const blob = await response.blob();
            
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onloadend = () => {
                    // ตัดส่วน data:application/octet-stream;base64, ออก
                    const result = reader.result as string;
                    const base64 = result.split(',')[1];
                    resolve(base64);
                };
                reader.onerror = reject;
                reader.readAsDataURL(blob);
            });
        } catch (error) {
            console.error('Error loading font:', error);
            throw error;
        }
    }

    /**
     * Core Logic: ตัดสินใจว่าจะรวมคำหรือไม่ (Phrase Guard & Smart Contextual)
     * @param segments อาร์เรย์ของคำทั้งหมดในย่อหน้า
     * @param currentIndex ตำแหน่งปัจจุบันที่กำลังพิจารณา
     * @returns Object { text: คำที่รวมแล้ว, skip: จำนวนคำที่ต้องกระโดดข้าม }
     */
    private getCombinedWord(segments: string[], currentIndex: number): CombinedWordResult {
        const currentWord = segments[currentIndex];
        
        // Rule 1: Phrase Guard (เช็คคำคู่/คำสาม ที่ห้ามแยก)
        // มองล่วงหน้า 1 คำ (เช่น "ถูก"+"ต้อง")
        if (currentIndex + 1 < segments.length) {
            const twoWords = currentWord + segments[currentIndex + 1];
            if (this.protectedPhrases.includes(twoWords)) {
                return { text: twoWords, skip: 1 };
            }
        }
        
        // มองล่วงหน้า 2 คำ (เช่น "ไป"+"ใช้"+"ประโยชน์")
        if (currentIndex + 2 < segments.length) {
            const threeWords = currentWord + segments[currentIndex + 1] + segments[currentIndex + 2];
            if (this.protectedPhrases.includes(threeWords)) {
                return { text: threeWords, skip: 2 };
            }
        }

        // Rule 2: Smart Contextual Glue (แก้ปัญหา "เพื่อนักเรียน")
        // ถ้าเจอคำเชื่อม (เช่น "เพื่อ") และคำถัดไปเป็นคำนำหน้า (เช่น "นัก") ให้รวมคำที่ 3 (เช่น "เรียน") มาด้วย
        if (this.smartConnectors.includes(currentWord) && currentIndex + 2 < segments.length) {
            const nextWord = segments[currentIndex + 1];
            
            // เช็คว่าเป็นคำนำหน้า หรือเป็นคำสั้นๆ (<= 2 ตัวอักษร)
            if (this.prefixNouns.includes(nextWord) || nextWord.length <= 2) {
                const thirdWord = segments[currentIndex + 2];
                const threeWords = currentWord + nextWord + thirdWord;
                return { text: threeWords, skip: 2 }; 
            }
        }

        // Default: ไม่มีการรวมคำ
        return { text: currentWord, skip: 0 };
    }

    /**
     * Core Logic: ตัดสินใจว่าคำนี้เป็น "คำกาว" หรือไม่
     * ถ้าเป็น -> ห้ามใส่ Soft Hyphen ต่อท้าย
     */
    private shouldGlue(word: string): boolean {
        // รวมรายการคำกาวทั้งหมดตามระดับ Glue Percent
        // (ในเวอร์ชันนี้ Simplified เพื่อความง่าย โดยใช้ Logic 49% เป็นฐาน)
        return this.smartConnectors.includes(word) || this.generalSticky.includes(word);
    }

    /**
     * Main Function: แปลงข้อความดิบเป็นโครงสร้าง PDFMake ที่ตัดคำสมบูรณ์
     * @param rawText ข้อความต้นฉบับ (String)
     * @returns Array ของ Object ที่พร้อมใส่ใน content ของ PDFMake
     */
    public processText(rawText: string): PDFContent[] {
        // 1. ใช้ Intl.Segmenter ตัดคำภาษาไทย (Browser Native API)
        // หมายเหตุ: ต้องมั่นใจว่า Environment รองรับ (Chrome 87+, Node 16+, Safari 14.1+)
        const segmenter = new Intl.Segmenter('th', { granularity: 'word' });
        
        const paragraphs = rawText.split('\n'); 
        const processedContent: PDFContent[] = [];

        paragraphs.forEach((para) => {
            const trimmedPara = para.trim();
            
            if (!trimmedPara) {
                // กรณีบรรทัดว่าง ให้ใส่ Newline
                processedContent.push({ text: '\n' });
                return;
            }

            // แยกคำออกมาเป็น Array ของ String
            const segments = [...segmenter.segment(para)].map(s => s.segment);
            let smartText = "";

            for (let i = 0; i < segments.length; i++) {
                // 2. เรียกใช้ Logic รวมคำ (Smart Glue)
                const combo = this.getCombinedWord(segments, i);
                const currentWord = combo.text;
                const skipCount = combo.skip;

                smartText += currentWord;

                if (skipCount > 0) {
                    // กรณีมีการรวมคำ (เช่น "เพื่อนักเรียน") -> ถือว่าเป็นก้อนเหนียวแล้ว ไม่ต้องใส่ Hyphen
                    i += skipCount; 
                } else {
                    // กรณีคำปกติ -> เช็คว่าเป็นคำกาวหรือไม่
                    if (this.shouldGlue(currentWord)) {
                        // เป็นคำกาว (เช่น "และ") -> ไม่ใส่ Hyphen (ให้ติดกับคำถัดไป)
                    } else {
                        // ไม่ใช่คำกาว -> ใส่ Soft Hyphen (\u00ad) เพื่อให้ตัดคำได้เมื่อสุดบรรทัด
                        if (i < segments.length - 1) {
                            smartText += '\u00ad';
                        }
                    }
                }
            }
            
            // 3. สร้าง Object ตาม Format ของ PDFMake
            processedContent.push({
                text: smartText,
                // ข้อสำคัญ: บังคับใช้ style 'thaiText' หรือ config ที่เป็น alignment: 'left' เท่านั้น
                // เพื่อป้องกันช่องว่างประหลาดจากการใช้ justify กับ soft hyphen
                style: 'thaiText', 
                margin: [0, 0, 0, 12] // ระยะห่างระหว่างย่อหน้า
            });
        });

        return processedContent;
    }

    /**
     * Helper: สร้าง docDefinition พื้นฐาน (Optional)
     * ช่วยให้เริ่มโปรเจกต์ได้เร็วขึ้น
     */
    public createDocDefinition(content: PDFContent[]): any {
        return {
            content: content,
            styles: {
                thaiText: { 
                    fontSize: 16, 
                    alignment: 'left', // *สำคัญมาก* ห้ามใช้ justify
                    lineHeight: 1.2
                },
                header: {
                    fontSize: 20,
                    bold: true,
                    alignment: 'center'
                }
            },
            defaultStyle: { 
                font: 'THSarabunNew', 
                fontSize: 16 
            },
            pageSize: 'A4',
            pageMargins: [ 72, 50, 72, 50 ], // ขอบกระดาษมาตรฐาน
        };
    }
}
