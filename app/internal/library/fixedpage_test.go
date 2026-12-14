package library

import (
	"strings"
	"testing"

	"epubmaker-desktop/internal/html"
	"epubmaker-desktop/internal/storage"
)

var pageJPEG = []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F'}

// A pre-paginated page keeps its picture in the book's stylesheet, as
// `#page003 { background-image: url(…) }`, with the text laid over it as
// absolutely positioned spans. The reader loads no book CSS and ADR-20 pins
// everything to position:static, so both halves were lost: no picture, and the
// overlay stacked into a column of loose words. The page has to come back as the
// picture it is.
func TestRenderChapterDrawsAPrePaginatedPageAsItsPicture(t *testing.T) {
	resetLibraryTables(t)
	insertBookRow(t, "fx", "固定版式")
	insertChapterRow(t, "fx", "p3", 0)

	page := `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head>
<link type="text/css" rel="stylesheet" href="styles/styles.css"/>
<meta content="width=870, height=1297" name="viewport"/>
</head><body>
<div id="page003" style="position:absolute;left:0px;top:0px;width:870px;height:1297px;">
<div style="position:absolute;left:0101px;top:0048px"><span id="word1">FIERCE</span> <span id="word2">FEMALES</span></div>
<div style="position:absolute;left:0319px;top:1231px"><span id="word13">KENNY</span> <span id="word14">ABDO</span></div>
</div>
</body></html>`
	if err := storage.WriteContent("fx", "chp3.xhtml", []byte(page)); err != nil {
		t.Fatal(err)
	}
	css := `body {background-color:#FFFFFF;}
#cover {background-image: url("../images/cover.jpg");background-size: auto 100%;}
#page003 {background-image: url("../images/page003.jpg");background-size: auto 100%;background-repeat: no-repeat;background-position: center;position: absolute;width: 870px;height: 1297px;}`
	if err := storage.WriteContent("fx", "styles/styles.css", []byte(css)); err != nil {
		t.Fatal(err)
	}
	if err := storage.WriteContent("fx", "images/page003.jpg", pageJPEG); err != nil {
		t.Fatal(err)
	}

	got, err := RenderChapter("fx", "p3")
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if !strings.Contains(got.HTML, `src="data:image/jpeg;base64,`) {
		t.Fatalf("the page picture is not in the render:\n%s", got.HTML)
	}
	if !strings.Contains(got.HTML, `alt="FIERCE FEMALES KENNY ABDO"`) {
		t.Errorf("the page text is not kept as alt text:\n%s", got.HTML)
	}
	if strings.Contains(got.HTML, "position:absolute") {
		t.Errorf("the overlay is still there and would stack on top of the picture:\n%s", got.HTML)
	}
}

// The same shape, but the picture the stylesheet names is not in storage. The
// page must fall back to its text: a broken <img> in place of the only content
// on the page would be worse than the pile of words it replaced.
func TestRenderChapterKeepsTheTextWhenThePagePictureIsMissing(t *testing.T) {
	resetLibraryTables(t)
	insertBookRow(t, "fx2", "缺图")
	insertChapterRow(t, "fx2", "c1", 0)

	text := `<div id="deco" style="position:absolute;left:0;top:0;width:870px;height:1297px;"><p>第一段</p></div>`
	if err := storage.WriteContent("fx2", "chc1.xhtml", []byte(html.WrapDocument("一", text))); err != nil {
		t.Fatal(err)
	}
	if err := storage.WriteContent("fx2", "styles/styles.css", []byte(`#deco {background-image: url("../images/deco.png");}`)); err != nil {
		t.Fatal(err)
	}

	got, err := RenderChapter("fx2", "c1")
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if strings.Contains(got.HTML, "background") {
		t.Errorf("a picture that is not on disk was used anyway:\n%s", got.HTML)
	}
	if !strings.Contains(got.HTML, "第一段") {
		t.Errorf("flowing text was thrown away:\n%s", got.HTML)
	}
}

// An ordinary chapter whose first element is a paragraph: no page box, so the
// picture path must not even be considered.
func TestRenderChapterIgnoresPagesWithoutAPageBox(t *testing.T) {
	resetLibraryTables(t)
	insertBookRow(t, "fx3", "普通")
	insertChapterRow(t, "fx3", "c1", 0)

	body := `<p id="p1">正文</p>`
	if err := storage.WriteContent("fx3", "chc1.xhtml", []byte(html.WrapDocument("一", body))); err != nil {
		t.Fatal(err)
	}
	if err := storage.WriteContent("fx3", "styles/styles.css", []byte(`#p1 {background-image: url("../images/p1.jpg");}`)); err != nil {
		t.Fatal(err)
	}
	if err := storage.WriteContent("fx3", "images/p1.jpg", pageJPEG); err != nil {
		t.Fatal(err)
	}

	got, err := RenderChapter("fx3", "c1")
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if strings.Contains(got.HTML, "data:image/jpeg") {
		t.Errorf("a paragraph was rendered as a page picture:\n%s", got.HTML)
	}
	if !strings.Contains(got.HTML, "正文") {
		t.Errorf("text lost:\n%s", got.HTML)
	}
}
